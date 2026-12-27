import SwiftUI
import UniformTypeIdentifiers

struct NewTaskView: View {
    /// New task in a project (Projects.swift): the head says so and the task goes into it (`projectId`); the project's
    /// folder replaces Automatic on the server, a folder picked here wins.
    var project: ProjectsInfo.Project? = nil
    /// Opened from Scheduled ("New scheduled chat"): start with Repeat enabled.
    var startRepeat: Bool = false
    let onCreated: (String) -> Void
    @EnvironmentObject var store: Store
    @Environment(\.dismiss) private var dismiss
    @State private var prompt = ""
    /// The id of a new task that did not start, with its text: the same text sent again keeps the id (and so the
    /// Idempotency-Key), so a try whose answer was lost never becomes a second task (#984).
    @State private var kept: (id: String, text: String)?
    @State private var folders: [Folder] = []
    /// "auto": Dreamshift picks the folder from the task, or makes a new one. The default for every new task.
    @State private var cwd = "auto"
    @State private var place = ""
    /// Incognito: the agent runs in an empty box and knows nothing of the person. No folder, no place.
    @State private var incognito = false
    /// Repeat on a schedule (web/repeat.ts).
    @State private var repeatSchedule: RepeatSchedule
    @State private var pickingRepeat = false
    /// Start came before the words of a chat that repeats were there (RepeatSchedule.needsWords): it says so until they are.
    @State private var refused = false
    @State private var showFolderRef = false
    @State private var folderRefFromAt = false

    init(project: ProjectsInfo.Project? = nil, startRepeat: Bool = false, onCreated: @escaping (String) -> Void) {
        self.project = project
        self.startRepeat = startRepeat
        self.onCreated = onCreated
        _repeatSchedule = State(initialValue: startRepeat ? .weekdayDefault : .off)
        _pickedProjectId = State(initialValue: project?.id)
    }
    /// The model picked here (nil: the default model; provider "auto": Automatic) and its options (reasoning, speed, …).
    @State private var model: ModelRows.Pick?
    @State private var traits: ModelOptions.Traits = [:]
    @State private var models: [ModelItem] = []
    @State private var providers: [ProviderUsage] = []
    @State private var pickingModel = false
    @State private var showHireBot = false
    @State private var error: String?
    /// The project of a draft that did not start and came back here (when New task opened outside a project).
    @State private var draftProject: String?
    /// The project picked on New task (defaults to `project?.id` when opened from a project).
    @State private var pickedProjectId: String?
    @State private var creatingProject = false
    /// The waiting draft this New task took: it waits again when New task closes without Start (#3123).
    @State private var took: WaitingDraft?

    private var activeProject: ProjectsInfo.Project? {
        guard let id = pickedProjectId else { return nil }
        return store.projects?.project(id) ?? (project?.id == id ? project : nil)
    }
    @FocusState private var focused: Bool
    // Held, not observed (see TaskDetailView): only the voice row below observes them. Owned by VoiceRecorder, so
    // closing New task never ends a recording (the RecordingPill shows it until the person ends it).
    private var dictation: Dictation { VoiceRecorder.shared.box(DictationJobs.newTask).dictation }
    private var voice: VoiceNote { VoiceRecorder.shared.box(DictationJobs.newTask).voice }
    @StateObject private var files = AttachmentDraft()
    /// Voice tasks whose start failed: their recordings wait here to be sent again.
    @ObservedObject private var voiceOutbox = VoiceOutbox.shared
    @ObservedObject private var dictationJobs = DictationJobs.shared

    var body: some View {
        NavigationStack {
            Form {
                if store.offline { Section { OfflineNote() }.listRowBackground(Color.clear).listRowInsets(EdgeInsets()) }
                Section(tr("Chat")) {
                    // As in the reply box: tap the mic to speak the task, live grey text shows while recording and
                    // transcribing, ✓ puts the cleaned text into the box to edit, and Start sends it once ready.
                    VoiceObserving(voice: voice, dictation: dictation) {
                        let livePreview = [dictationJobs.preview(DictationJobs.newTask), voice.phase != .idle ? dictation.live : ""]
                            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                            .filter { !$0.isEmpty }
                            .joined(separator: " ")
                        VStack(alignment: .leading, spacing: 4) {
                            ZStack(alignment: .topLeading) {
                                if prompt.isEmpty, !livePreview.isEmpty {
                                    Text(livePreview)
                                        .font(.body).foregroundStyle(Palette.inkFaint)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .allowsHitTesting(false)
                                }
                                TextField(livePreview.isEmpty ? tr("What should the agent do?") : "", text: Binding(get: { prompt }, set: { next in
                                    let grew = next.count == prompt.count + 1
                                    prompt = next
                                    if grew && FolderRefRules.atTrigger(next) && store.api != nil && !store.offline && !incognito {
                                        folderRefFromAt = true
                                        showFolderRef = true
                                    }
                                }), axis: .vertical)
                                    .lineLimit(4 ... 12).focused($focused)
                                    .pastesFiles(into: files, api: store.api, focused: focused)
                            }
                            if !prompt.isEmpty, !livePreview.isEmpty {
                                Text(livePreview)
                                    .font(.body).foregroundStyle(Palette.inkFaint)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(alignment: .center, spacing: 8) {
                                if voice.phase == .idle {
                                    AttachButton(files: files, api: store.api,
                                                 onFolderRef: (store.api != nil && !store.offline && !incognito) ? {
                                                     folderRefFromAt = false
                                                     showFolderRef = true
                                                 } : nil).composerSlot()
                                    DictationStatus(dictation: dictation, quietWhileRecording: true)
                                    Spacer()
                                } else {
                                    VoiceRecordingBar(voice: voice, dictation: dictation, done: stopToBox)
                                }
                                if dictation.busy && voice.phase == .idle {
                                    ShimmerMark(size: 20).frame(width: 34, height: 34)
                                } else if store.me?.micShown != false && voice.phase == .idle {
                                    VoiceMicButton(voice: voice, dictation: dictation, prepare: { focused = false; dictation.prefix = prompt },
                                                   stop: stopToBox)
                                    .composerSlot()
                                }
                            }
                            .animation(.easeOut(duration: 0.18), value: voice.phase)
                            DictationJobStatus(box: DictationJobs.newTask, sends: !repeatSchedule.needsWords)
                            if refused && speaking && repeatSchedule.needsWords {
                                Text(tr("A chat that repeats needs written words: wait for the dictated text, or turn Repeat off."))
                                    .font(.footnote).foregroundStyle(Palette.danger)
                            }
                        }
                        .onChange(of: speaking) { _, on in if !on { refused = false } }
                    }
                    if !files.isEmpty {
                        AttachmentChips(files: files)
                    }
                }
                if !incognito {
                    Section {
                        Button { pickingRepeat = true } label: {
                            HStack(spacing: 8) {
                                Label(tr("Repeat"), systemImage: "repeat").foregroundStyle(Palette.ink)
                                Spacer(minLength: 8)
                                Text(repeatSchedule.words).foregroundStyle(.secondary).lineLimit(1)
                                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Palette.inkFaint)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    } footer: {
                        if repeatSchedule.kind != .off {
                            Text(tr("First run starts now, then it repeats on this schedule."))
                        }
                    }
                }
                if !voiceOutbox.unsentNewTasks.isEmpty {
                    Section {
                        ForEach(voiceOutbox.unsentNewTasks) { it in unsentRow(it) }
                    } header: { Text(tr("Not started")) } footer: {
                        Text(tr("These new chats by voice could not start. The recordings are kept on this {device} until you send or delete them.", ["device": Device.name]))
                    }
                }
                if store.me?.incognito == true {
                    Section {
                        Toggle(isOn: $incognito) { Label(tr("Incognito"), systemImage: "eyeglasses") }
                            .tint(Palette.live) // the global tint (ink) is near white in dark mode: the white knob would vanish
                            .onChange(of: incognito) { _, on in
                                if on {
                                    pickedProjectId = nil
                                    repeatSchedule.kind = .off
                                }
                            }
                    } footer: {
                        Text(incognito ? tr("The agent runs in an empty box. It knows nothing of you, your files, memory or connectors, and nothing of the server.") : tr("An agent that knows nothing of you."))
                    }
                }
                if !incognito {
                    Section {
                        Menu {
                            Button {
                                pickedProjectId = nil
                            } label: {
                                if activeProject == nil { Label(tr("No project"), systemImage: "checkmark") } else { Text(tr("No project")) }
                            }
                            if let list = store.projects?.projects, !list.isEmpty {
                                ForEach(list) { p in
                                    Button {
                                        pickedProjectId = p.id
                                    } label: {
                                        if activeProject?.id == p.id { Label(p.name, systemImage: "checkmark") } else { Text(p.name) }
                                    }
                                }
                            }
                            Divider()
                            Button(tr("New project…"), systemImage: "folder.badge.plus") {
                                creatingProject = true
                            }
                            .disabled(store.offline)
                        } label: {
                            HStack(spacing: 8) {
                                Text(tr("Project")).foregroundStyle(Palette.ink)
                                Spacer(minLength: 8)
                                Text(activeProject?.name ?? tr("No project")).foregroundStyle(.secondary).lineLimit(1)
                                Image(systemName: "chevron.up.chevron.down").font(.caption).foregroundStyle(Palette.inkFaint)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                if store.me?.caps?.bots == true && !incognito && files.isEmpty && activeProject == nil {
                    Section {
                        Button { showHireBot = true } label: {
                            Label(tr("Hire a Bot"), systemImage: "person.badge.plus")
                        }
                        .disabled(store.offline)
                    } footer: {
                        Text(tr("A teammate with a job and its own schedule"))
                    }
                }
                // Developer off (Optional features): no folder, model or place here, like the web's New task; the task
                // starts on the Automatic folder, the default model and the default place (`create`).
                if !incognito && store.developer {
                Section {
                    NavigationLink {
                        FolderSearchView(
                            current: cwd,
                            title: tr("Folder"),
                            noneLabel: tr("Automatic"),
                            noneValue: "auto",
                            initialFolders: folders
                        ) { picked in
                            cwd = picked ?? "auto"
                        }
                    } label: {
                        LabeledContent(tr("Folder")) {
                            Text(cwd == "auto" ? tr("Automatic") : DefaultFolderRow.name(cwd))
                                .foregroundStyle(.secondary)
                        }
                    }
                    if !cwd.isEmpty && cwd != "auto" { Text(cwd).font(.caption).foregroundStyle(.secondary) }
                } footer: {
                    if cwd == "auto", let f = activeProject?.cwd, !f.isEmpty {
                        Text(tr("Default working folder: {folder}", ["folder": f]))
                    } else if cwd == "auto" { Text(tr("Dreamshift picks the folder from the chat, or makes a new one.")) }
                }
                }
                if !incognito && store.developer { Section { modelField } }
                if store.places.count > 1 && !incognito && store.developer {
                    Section {
                        Picker(tr("Runs on"), selection: $place) {
                            ForEach(store.places) { p in PlaceRowLabel(place: p).tag(p.id) }
                        }
                        .pickerStyle(.navigationLink)
                    } header: { Text(tr("Place")) } footer: {
                        Text(tr("Every place has the same account, connectors and logins."))
                    }
                }
                if let error { Text(error).foregroundStyle(.red) }
                // More drafts that did not start wait: one comes back each time New task opens empty (web NewSession).
                if !store.waitingDrafts.isEmpty {
                    Text(prompt.isEmpty ? tr("Reopen New chat to recover the saved draft.") : tr("Send or clear this draft, then reopen New chat to recover the previous one."))
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            .sheet(isPresented: $pickingModel) {
                if let api = store.api {
                    ModelPicker(current: model ?? .init(provider: "", model: ""), picked: traits, api: api,
                                startTab: UserDefaults.standard.string(forKey: "demoModelTab"), onTraits: { traits = $0 }) { provider, m in
                        pickingModel = false
                        let next = ModelRows.Pick(provider: provider, model: m ?? (provider == "auto" ? "auto" : ""))
                        if next != model { traits = [:] }  // a new model starts with its defaults
                        model = next
                    }
                }
            }
            .sheet(isPresented: $creatingProject) {
                ProjectEditorSheet(onCreated: { id in pickedProjectId = id })
                    .environmentObject(store)
            }
            .sheet(isPresented: $showHireBot) {
                HireBotSheet(initial: prompt) { id in
                    dismiss()
                    onCreated(id)
                }
                .environmentObject(store)
            }
            .sheet(isPresented: $pickingRepeat) {
                RepeatPickerSheet(initial: repeatSchedule, edit: false) { picked in
                    repeatSchedule = picked
                }
            }
            .sheet(isPresented: $showFolderRef) {
                if let api = store.api {
                    let base = cwd == "auto" ? (activeProject?.cwd ?? "") : cwd
                    FolderRefPicker(api: api, base: base) { label in
                        prompt = FolderRefRules.insertFolder(prompt, label: label, replaceTrailingAt: folderRefFromAt)
                        folderRefFromAt = false
                    }
                }
            }
            .navigationTitle(activeProject.map { tr("New chat in {project}", ["project": $0.name]) } ?? tr("New chat"))
            .scrollDismissesKeyboard(.interactively)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(tr("Cancel")) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(tr("Start##verb")) { start() }
                        .disabled((prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !dictationJobs.working(DictationJobs.newTask) && voice.phase == .idle) || cwd.isEmpty || store.offline)
                }
            }
            // A share that came while New task is open already.
            .onChange(of: store.shared) { _, _ in takeShared() }
            // A dictated text that is ready goes into the box while New task shows (DictationJobs).
            .onAppear {
                files.onImageRemoved = { n in prompt = ImageRefRules.dropRef(prompt, n) }
                DictationJobs.shared.show(DictationJobs.newTask) { said in prompt = LiveSpeech.join(prompt, said) }
                VoiceRecorder.shared.show(DictationJobs.newTask)
            }
            .onDisappear {
                DictationJobs.shared.hide(DictationJobs.newTask)
                VoiceRecorder.shared.hide(DictationJobs.newTask)
                if let w = took?.back(text: prompt, newId: String(format: "%08x", UInt32.random(in: .min ... .max))) {
                    store.waitingDrafts.insert(w, at: 0)
                }
                took = nil
            }
            .task {
                // Chosen once, on opening: a start that fails later never changes the text being typed.
                if prompt.isEmpty {
                    if let d = store.newTaskDraft {
                        prompt = d
                        store.newTaskDraft = nil
                    } else if let w = WaitingDraft.take(&store.waitingDrafts, project: project?.id) {
                        prompt = w.text
                        kept = (w.id, w.text)
                        draftProject = w.projectId
                        if pickedProjectId == nil { pickedProjectId = w.projectId }
                        error = w.error
                        took = w
                    }
                }
                takeShared()
                #if DEBUG
                // `-demoNewVoice holding|locked`: the voice states on this screen for screenshots (no microphone in the simulator).
                if let v = UserDefaults.standard.string(forKey: "demoNewVoice") {
                    voice.begin()
                    voice.started = Date().addingTimeInterval(-5)
                    for i in 0 ..< 80 { voice.push(Float(0.2 + 0.6 * abs(sin(Double(i) * 0.41)))) }
                    dictation.state = .recording
                    if v == "locked" { voice.phase = .locked }
                    return
                }
                // `-demoNewModel <provider>/<model>`: New task with that model picked; `-demoNewModels 1` opens the picker.
                if let m = UserDefaults.standard.string(forKey: "demoNewModel"), let slash = m.firstIndex(of: "/") {
                    model = .init(provider: String(m[..<slash]), model: String(m[m.index(after: slash)...]))
                    traits = ["effort": .choice("high"), "fastMode": .on(true)]
                }
                if UserDefaults.standard.bool(forKey: "demoNewModels") {
                    Task { try? await Task.sleep(for: .seconds(2)); pickingModel = true }
                }
                // The Model row's shots: no keyboard over it.
                focused = UserDefaults.standard.string(forKey: "demoNewModel") == nil
                #else
                focused = true
                #endif
                guard let api = store.api else { return }
                // For the Model field's name, logo and options; the picker loads its own.
                async let m = try? api.models()
                async let p = try? api.providers()
                models = await m ?? []
                providers = await p ?? []
                do {
                    folders = try await api.folders()
                } catch { self.error = error.localizedDescription }
                await store.loadPlaces()
                if place.isEmpty { place = store.places.first { $0.default }?.id ?? store.places.first?.id ?? "" }
            }
        }
    }

    /// The model as a row like Folder: "Default", or the provider's logo, the model and its options ("Opus 5.6 · High ·
    /// Fast"). A tap opens the model picker (ModelPicker, the same as a task's, with the options bar).
    private var modelField: some View {
        let pick = model
        let m = pick.flatMap { p in models.first { $0.provider == p.provider && $0.id == p.model } }
        let name = pick == nil ? tr("Default") : pick?.provider == "auto" ? tr("Automatic") : (m?.label.flatMap { $0.isEmpty ? nil : $0 } ?? pick?.model ?? "")
        let detail = pick.map { ModelOptions.detail(ModelPicker.options(models, $0), traits).split(separator: " · ").map { tr(String($0)) }.joined(separator: " · ") } ?? ""
        let provider = pick.flatMap { p in ProviderUsage.agent(of: p.provider, in: providers) }
        return Button { pickingModel = true } label: {
            HStack(spacing: 8) {
                Text(tr("Model")).foregroundStyle(Palette.ink)
                Spacer(minLength: 8)
                if pick?.provider == "auto" { Image(systemName: "arrow.triangle.2.circlepath").foregroundStyle(.secondary) }
                else if let provider {
                    ProviderLogo(key: ModelRows.logoKey(.init(id: provider.id, name: provider.name, kind: provider.kind, ready: provider.ready, agent: provider.agent)), size: 16)
                }
                Text(detail.isEmpty ? name : "\(name) · \(detail)").foregroundStyle(.secondary).lineLimit(1)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Palette.inkFaint)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel([tr("Model"), name, detail].filter { !$0.isEmpty }.joined(separator: ", "))
    }

    /// What another app shared: its text goes into the box (after what is there), its files are attached and uploaded.
    private func takeShared() {
        guard let s = store.shared else { return }
        store.shared = nil
        if !s.text.isEmpty { prompt = prompt.isEmpty ? s.text : prompt + "\n\n" + s.text }
        if !s.files.isEmpty {
            files.addFiles(s.files, api: store.api)
            for f in s.files { try? FileManager.default.removeItem(at: f) }
        }
    }

    /// ✓ in the recording pill: the text comes into the box to edit (DictationJobs; with New task closed it waits as
    /// the next New task's text).
    private func stopToBox() {
        let st = store
        VoiceRecorder.shared.stopToBox(DictationJobs.newTask, before: prompt, api: store.api) { said in
            st.newTaskDraft = LiveSpeech.join(st.newTaskDraft ?? "", said)
        }
    }

    /// A recording runs or its text is still being written down.
    private var speaking: Bool { voice.phase != .idle || dictationJobs.working(DictationJobs.newTask) }

    /// Start: with dictated text still being written down (or a recording running), the task starts at once and its
    /// text follows when it is ready (VoiceOutbox with `asText`); else as typed. A chat that repeats waits for the text:
    /// it says so, and a recording that runs is written down (the web's `submit`).
    private func start() {
        guard speaking else { return create() }
        guard repeatSchedule.needsWords else { return sendDictated() }
        refused = true
        if voice.phase != .idle { stopToBox() }
    }

    /// ↑ in the recording bar (or Start while "Transcribing…"): the task starts now with the typed text, and the
    /// dictated text follows once it is written down. Only silence: nothing starts, the box keeps its text.
    private func sendDictated() {
        withAnimation { voice.reset() }
        var recs = DictationJobs.shared.take(DictationJobs.newTask).map { (file: $0.file, heard: $0.heard, voiceId: $0.voiceId) }
        if dictation.state == .recording, let file = dictation.finishRecording() { recs.append((file, dictation.lastHeard, nil)) }
        guard let first = recs.first else { return }
        // A second recording still being written down at the same moment (rare): the task takes the first one.
        for r in recs.dropFirst() { try? FileManager.default.removeItem(at: r.file) }
        create(voice: first)
    }

    /// A voice task that did not start: Send tries it again (same task id, so it never starts twice), Delete drops it.
    private func unsentRow(_ it: VoiceOutbox.Item) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "waveform").font(.caption.weight(.bold)).foregroundStyle(Palette.info)
                .frame(width: 26, height: 26).background(Palette.info.opacity(0.14), in: Circle())
            VStack(alignment: .leading, spacing: 2) {
                Text(it.typed.isEmpty ? tr("Voice message · {time}", ["time": VoiceBubble.clock(it.seconds)]) : it.typed).lineLimit(1)
                Text(it.failed ?? "").font(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
            Spacer()
            // Two capsules, not two plain words: side by side they read as one line of text (CapsuleButton).
            CapsuleButton(tr("Delete"), danger: true) { withAnimation { voiceOutbox.discard(it.id) } }
            CapsuleButton(tr("Send"), primary: true) {
                guard let n = it.newTask else { return }
                store.start(pendingTask(id: it.taskId, text: it.typed, voice: true, cwd: n.cwd, place: n.place ?? "", incognito: n.incognito))
                voiceOutbox.retry(it.id, store: store)
                dismiss()
                onCreated(it.taskId)
            }
            .disabled(store.offline)
        }
    }

    /// The task as the list shows it until Dreamshift has it.
    private func pendingTask(id: String, text: String, voice: Bool, cwd: String, place: String, incognito: Bool) -> TaskItem {
        let now = Date().timeIntervalSince1970 * 1000
        let cleaned = text.replacing(#/\[image[ \u{00A0}]#\d+\]/#, with: " ")
        let first = cleaned.split(separator: "\n", omittingEmptySubsequences: true)
            .map { $0.replacing(#/[ \t]+/#, with: " ").trimmingCharacters(in: .whitespaces) }
            .first(where: { !$0.isEmpty }) ?? ""
        // The server's title for a voice task until its transcript is in (routes/tasks.ts VOICE_TITLE).
        let title = first.count > 80 ? String(first.prefix(77)) + "…" : (first.isEmpty ? (voice ? "Voice message" : "New chat") : first)
        return TaskItem(id: id, title: title, prompt: text, cwd: cwd == "auto" || incognito ? "~" : cwd, status: "working", busy: true, pending: nil, updatedAt: now, createdAt: now, place: place.isEmpty || incognito ? nil : place, owner: store.me?.person, incognito: incognito ? true : nil)
    }

    /// Instant: the task shows and opens at once; uploads still running and the create call go on in the background
    /// (the app picks the task id, like web/NewSession.tsx). A failure takes it out again and brings the text back.
    /// `voice`: a recording (Dictation.finishRecording) that goes with the task; VoiceOutbox sends it, and keeps it when
    /// the task cannot start.
    private func create(voice rec: (file: URL, heard: String, voiceId: String?)? = nil) {
        let file = rec?.file
        let text = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = kept.flatMap { $0.text == text ? $0.id : nil } ?? String(format: "%08x", UInt32.random(in: .min ... .max))
        // Developer off: what the hidden rows would say by default (the web's NewSession: `developer ? cwdPicked : AUTO_FOLDER`).
        let dev = store.developer
        // The place stays the default one (`place` starts there; its row shows only with Developer).
        let cwd = dev ? self.cwd : "auto", place = self.place, incognito = self.incognito
        let t = pendingTask(id: id, text: text, voice: file != nil, cwd: cwd, place: place, incognito: incognito)
        let files = self.files
        let pick = incognito || !dev ? nil : model, picks = incognito || !dev ? [:] : traits
        let projectId = incognito ? nil : activeProject?.id
        let repeatCron = (incognito || file != nil) ? nil : repeatSchedule.toCron()
        let tz = repeatCron != nil ? TimeZone.current.identifier : nil
        // The new task shows under its project at once (the projects are read again only every 20 s).
        if let projectId, !incognito { store.projects?.taskProjects[id] = projectId }
        if let file {
            let st = store
            took = nil
            store.start(t)
            dismiss()
            onCreated(id)
            Task {
                let full = await files.composeWhenReady(text)
                VoiceOutbox.shared.send(taskId: id, file: file, typed: full, newTask: .init(cwd: cwd, place: place.isEmpty ? nil : place, incognito: incognito,
                                                                                                provider: pick?.provider, model: pick?.model, traits: picks.isEmpty ? nil : picks,
                                                                                                projectId: incognito ? nil : projectId), store: st,
                                        asText: true, heard: rec?.heard ?? "", voiceId: rec?.voiceId)
            }
            return
        }
        guard let api = store.api else { return }
        took = nil
        store.start(t)
        dismiss()
        onCreated(id)
        Task {
            do {
                let full = await files.composeWhenReady(text)
                let repeatCron = incognito ? nil : repeatSchedule.toCron()
                let created = try await api.newTask(prompt: full, cwd: incognito ? "" : cwd, place: place.isEmpty ? nil : place, id: id, incognito: incognito,
                                       provider: pick?.provider, model: pick?.model, traits: picks, projectId: projectId, repeatCron: repeatCron, tz: tz)
                store.finishStarting(id, task: created)
                if projectId != nil { store.projectsDue() }
                _ = await store.refresh()
            } catch {
                // The answer may be what got lost: when the server knows the id, the task did start.
                if await api.taskExists(id) == true {
                    store.finishStarting(id)
                    _ = await store.refresh()
                    return
                }
                store.drop(id)
                let why = tr("The chat did not start: {message}", ["message": error.localizedDescription])
                store.waitingDrafts.append(WaitingDraft(text: text, id: id, projectId: incognito ? nil : projectId, error: why))
                store.failure = why
            }
        }
    }
}

/// The toast over Settings when it is a sheet (the list's own bar is under it): a settings change with its Undo.
struct SettingsFlash: View {
    @EnvironmentObject var store: Store
    var body: some View {
        ZStack(alignment: .bottom) {
            if let f = store.flash {
                FlashBar(flash: f, undo: {
                    store.flash = nil
                    f.undo?()
                }, next: { store.flash = nil })
                .padding(.bottom, 16).padding(.horizontal, 16)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: store.flash)
    }
}

struct SettingsView: View {
    @EnvironmentObject var store: Store
    @AppStorage(Store.autoNextKey) private var autoNext = false
    /// Settings › Chats. `-demoBehavior 1` opens it (screenshots).
    /// Add server (the card on top while Dreamshift runs on one computer alone).
    @State private var addingServer = false
    @State private var showBehavior = UserDefaults.standard.bool(forKey: "demoBehavior")
    /// `-demoTodos 1` (simulator shots): opens Settings › To-dos at once.
    @State private var showTodos = UserDefaults.standard.bool(forKey: "demoTodos")
    @State private var showDemoAccounts = UserDefaults.standard.string(forKey: "demoAccounts") != nil
    /// Settings › Environments (the map). `-demoEnvironments 1` opens it (screenshots).
    @State private var showEnvironments = UserDefaults.standard.bool(forKey: "demoEnvironments")
    /// `-demoPage logins|keys|computer|passwords` (simulator shots of the settings lists): opens that page at once.
    @State private var demoPage = UserDefaults.standard.string(forKey: "demoPage")
    /// Settings › Notifications. `-demoNotifications 1` opens it (screenshots).
    @State private var showNotifications = UserDefaults.standard.bool(forKey: "demoNotifications")
    /// Server mode: the computer's state for the Your computer row (the page itself is MacView).
    @State private var mac: MacPage?
    /// The server's updates, for the Maintenance row's short state (ServerInfo.summary).
    @State private var serverUpdate: ServerUpdate?
    /// The first answers for the rows' states came (or failed): until then those rows shimmer, never a wrong "Offline".
    @State private var macLoaded = false
    @State private var updateLoaded = false
    /// SERVER = DESKTOP = MOBILE: set when this app is not on the server's channel (server/track.ts).
    @State private var track: TrackReport?
    /// The side products' switches and use: the Messenger apps row's state (Off while the personal assistant is off).
    @State private var facts: FeatureFacts?
    /// Keys that need the person (a missing value, a failed check), for the Keys row.
    @State private var keysNeed = 0
    /// Settings › Keybindings shows while a keyboard is connected.
    @ObservedObject private var keyboard = HardwareKeyboard.shared
    @Environment(\.dismiss) private var dismiss

    /// In the Settings tab of the list (its own stack is the list's): a large title and no Done.
    var inTab = false

    var body: some View {
        // As a sheet it covers the list, whose bar shows the toast: Settings shows it itself (a change with Undo).
        if inTab { content } else { NavigationStack { content }.overlay(alignment: .bottom) { SettingsFlash() } }
    }

    private var isDemo: Bool { store.pairing?.isDemo == true }

    private var content: some View {
        // The same tree as the web's Settings (web/settings.cases.json, SettingsTree.swift): the profile on top, then
        // the groups Preferences, AI agents, Connections and Dreamshift with their sections in order.
        Form {
            // Dreamshift on one computer alone (no server, no other saved server): the card on top that leads to Add server
            // (the web's serverHint).
            if !Host.isServer, !isDemo, store.servers.count < 2 {
                Section { serverHint }
            }
            Section {
                NavigationLink { Self.destination(SettingsTree.profileId) } label: { profileRow }
            }
            ForEach(SettingsTree.groups, id: \.self) { group in
                let rows = SettingsTree.sections(in: group).filter { shows($0) }
                if !rows.isEmpty {
                    Section {
                        ForEach(rows, id: \.id) { e in row(e) }
                    } header: { Text(tr(group)) }
                }
            }
        }
        .navigationTitle(tr("Settings"))
        .sheet(isPresented: $addingServer) {
            NavigationStack { PairView(onClose: { addingServer = false }) }.environmentObject(store)
        }
        .task { if Host.isServer, let api = store.api { mac = try? await api.mac() }; macLoaded = true }
        .task { if Host.isServer, !isDemo, let api = store.api { serverUpdate = try? await api.serverUpdate() }; updateLoaded = true }
        .task { if !isDemo, let api = store.api { track = try? await api.track() } }
        .task { if !isDemo, let api = store.api { facts = try? await FeatureFacts.load(api) } }
        .task { if !isDemo, let api = store.api { keysNeed = (try? await api.secretsNeeds()) ?? 0 } }
        .navigationDestination(isPresented: $showBehavior) { BehaviorView() }
        .navigationDestination(isPresented: $showTodos) { TodoSettingsView() }
        .navigationDestination(isPresented: $showDemoAccounts) { AIModelsView() }
        .navigationDestination(isPresented: $showEnvironments) { DevicesView() }
        .navigationDestination(isPresented: $showNotifications) { NotificationsView() }
        .navigationDestination(isPresented: Binding(get: { demoPage != nil }, set: { if !$0 { demoPage = nil } })) {
            switch demoPage {
            case "keys": SecretsView()
            case "computer": MacView()
            case "passwords": VaultView()
            default: LoginsView()
            }
        }
        .navigationBarTitleDisplayMode(inTab ? .large : .inline)
        .toolbar { if !inTab { ToolbarItem(placement: .confirmationAction) { Button(tr("Done")) { dismiss() } } } }
    }

    /// Runtime conditions only hide a section, never move it (the spec's rule).
    private func shows(_ e: SettingsTree.Entry) -> Bool {
        switch e.id {
        // Only with a paired computer: pairing starts on the computer, and without one this row has nothing to do.
        case "mac": return Host.isServer && mac?.paired != nil
        case "connectors": return store.pairing != nil && !isDemo
        // GitHub's sign-in and app live on the server; the demo has none.
        case "connector-github": return store.pairing != nil && !isDemo
        // Keys is a page inside it (the spec's `parent`): listed whenever Keys can be read, or the server has protected
        // connectors or website logins.
        case "passwords": return store.showProtected || (store.pairing != nil && !isDemo)
        // The pages below talk to the server; the demo has none of their calls.
        case "memory", "webhooks", "chats": return store.pairing != nil && !isDemo
        // The server browser; on a single computer only its Dreamshift Chrome (its agents use that computer's own Chrome).
        case "browser": return store.pairing != nil && !isDemo
        // Admins of a shared server (GET/POST /api/people-admin refuse everyone else), and the one person of a server for
        // one person, who sees there how it becomes a team server (caps.team; an older server: admins of a shared one).
        case "people": return (store.multiplayer ? store.me?.admin == true : store.me?.caps?.team == true) && !isDemo
        // To-dos: the person's style, groups and imports live on the server (the demo shows style and groups).
        case "todos": return store.pairing != nil
        // Keys on a keyboard: only while one is connected (PhoneKeys.swift).
        case "keybindings": return keyboard.connected
        default: return true
        }
    }

    @ViewBuilder private func row(_ e: SettingsTree.Entry) -> some View {
        switch e.id {
        case "behavior":
            NavigationLink { Self.destination(e.id) } label: { rowLabel(e, value: behaviorSummary) }
        case "todos":
            NavigationLink { Self.destination(e.id) } label: { rowLabel(e) }
        case "notifications":
            NavigationLink { Self.destination(e.id) } label: { rowLabel(e, value: Push.shared.enabled ? nil : tr("Off")) }
        case "voice":
            NavigationLink { Self.destination(e.id) } label: { rowLabel(e, value: store.me?.voice == false ? tr("Off") : nil) }
        case "app":
            NavigationLink { Self.destination(e.id) } label: { rowLabel(e) }
        case "keybindings":
            NavigationLink { Self.destination(e.id) } label: { rowLabel(e) }
        case "accounts":
            NavigationLink { Self.destination(e.id) } label: { rowLabel(e) }
        case "connectors":
            NavigationLink { Self.destination(e.id) } label: {
                HStack {
                    Label(tr(e.key), systemImage: e.icon)
                    Spacer()
                    if store.brokenLogins > 0 { Badge(store.brokenLogins == 1 ? tr("1 needs you") : tr("{n} need you", ["n": store.brokenLogins]), tone: .bad, size: .sm) }
                }
            }
        case "connector-github":
            NavigationLink { Self.destination(e.id) } label: { rowLabel(e) }
        case "passwords":
            // A key that needs you shows on this row: Keys is a page inside Passwords and keys.
            NavigationLink { Self.destination(e.id) } label: {
                HStack {
                    Label(tr(e.key), systemImage: e.icon)
                    Spacer()
                    if keysNeed > 0 { Badge(keysNeed == 1 ? tr("1 needs you") : tr("{n} need you", ["n": keysNeed]), tone: .bad, size: .sm) }
                }
            }
        case "mac":
            NavigationLink { Self.destination(e.id) } label: { rowLabel(e, value: !macLoaded ? nil : mac?.online == true ? tr("Connected") : tr("Offline"), loading: !macLoaded) }
        case "places":
            NavigationLink { Self.destination(e.id) } label: { rowLabel(e) }
        case "usage":
            NavigationLink { Self.destination(e.id) } label: { rowLabel(e) }
        case "care":
            NavigationLink { Self.destination(e.id) } label: {
                HStack {
                    Label(tr(e.key), systemImage: e.icon)
                    Spacer()
                    if track?.mismatch == true {
                        Text(tr("Not on the server's channel")).font(.caption).foregroundStyle(Color.orange).lineLimit(1)
                    } else if !isDemo, store.pairing != nil, !updateLoaded {
                        Skeleton(width: 64, height: 11)
                    } else if !isDemo, store.pairing != nil {
                        Text(ServerInfo.summary(offline: store.offline, update: serverUpdate, behind: serverUpdate?.version?.behind))
                            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
            }
        case "memory":
            NavigationLink { Self.destination(e.id) } label: { rowLabel(e) }
        case "chats":
            NavigationLink { Self.destination(e.id) } label: {
                let apps = facts.map(ChatApp.list) ?? []
                let linked = apps.filter { $0.state == tr("Linked") }.count
                HStack {
                    Label(tr(e.key), systemImage: e.icon)
                    Spacer()
                    if apps.contains(where: \.warn) {
                        Badge(tr("Needs you"), tone: .bad, size: .sm)
                    } else if linked > 0 {
                        Text(tr("{n} linked", ["n": linked])).font(.caption).foregroundStyle(.secondary)
                    } else if let f = facts, !f.on("assistant") {
                        // Listed also while the assistant is off: its switch sits on top of the page.
                        Text(tr("Off")).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        case "webhooks":
            NavigationLink { Self.destination(e.id) } label: { rowLabel(e) }
        case "browser":
            NavigationLink { Self.destination(e.id) } label: { rowLabel(e) }
        case "people":
            NavigationLink { Self.destination(e.id) } label: { rowLabel(e) }
        default:
            EmptyView()
        }
    }

    /// The page of a Settings section by its id (SettingsTree; the profile and the pages inside a section with their own
    /// spec too): what its row opens, and what an agent's Settings page for the chat opens over it (SettingsAsk.swift).
    @ViewBuilder static func destination(_ id: String) -> some View {
        switch id {
        case SettingsTree.profileId: ProfileView()
        case "behavior": BehaviorView()
        case "todos": TodoSettingsView()
        case "todo-import": TodoImportView()
        case "notifications": NotificationsView()
        case "voice": VoiceView()
        case "app": AppView()
        case "keybindings": KeybindingsView()
        case "accounts": AIModelsView()
        case "memory": MemoryView()
        case "usage": UsageReportView()
        case "connectors": LoginsView()
        case "connector-github": GithubSettingsView()
        case "passwords": VaultView()
        case "secrets": SecretsView()
        case "browser": AgentBrowserView()
        case "chats": ChatAppsView()
        case "webhooks": WebhooksView()
        case "mac": MacView()
        case "places": DevicesView()
        case "care": CareView()
        case "people": PeopleView()
        default: EmptyView()
        }
    }

    private func rowLabel(_ e: SettingsTree.Entry, value: String? = nil, loading: Bool = false) -> some View {
        HStack {
            if e.id == "connector-github" {
                // GitHub's own mark (the same asset as To-dos › Import), not a code symbol.
                Label { Text(tr(e.key)) } icon: { Image("logo-src-github").resizable().renderingMode(.template).scaledToFit().frame(width: 20, height: 20) }
            } else {
                Label(tr(e.key), systemImage: e.icon)
            }
            Spacer()
            if loading { Skeleton(width: 64, height: 11) }
            else if let value { Text(value).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
        }
    }

    /// The recommendation to use a server: a badge, the sentence, why, and the button that opens Add server.
    private var serverHint: some View {
        VStack(alignment: .leading, spacing: 8) {
            Badge(tr("Recommended"), tone: .now)
            Text(tr("We highly recommend using Dreamshift with a server")).font(.body.weight(.semibold)).foregroundStyle(Palette.ink)
            Text(tr("Your agents keep working when this computer sleeps or is off, and every device you own reaches them."))
                .font(.subheadline).foregroundStyle(Palette.inkMuted)
            Button(tr("Set up a server")) { addingServer = true }
                .buttonStyle(InkButtonStyle())
        }
        .padding(.vertical, 4)
    }

    /// The profile on top: one row like the others (the web's), Profile settings with the person's picture or first
    /// letter in the icon's place and no second line.
    private var profileRow: some View {
        let name = store.me?.shownName
        return Label {
            Text(tr(SettingsTree.profileLabel))
        } icon: {
            if let id = store.me?.person, let p = store.people[id] {
                PersonAvatar(person: p, size: 24)
            } else if let name {
                PersonAvatar(person: PersonItem(id: "me", name: name, color: nil, avatar: nil), size: 24)
            } else {
                Image(systemName: "person.crop.circle")
            }
        }
    }

    /// The Sessions row's hint: what differs from the defaults, else "Default".
    private var behaviorSummary: String {
        var on: [String] = []
        if autoNext { on.append(tr("Next chat")) }
        if store.me?.workingChip == true { on.append(tr("Working separately")) }
        return on.isEmpty ? tr("Default") : on.joined(separator: " · ")
    }
}

/// Settings › Profile: who you are (your name, the picture on a shared server, who you are signed in as), nothing else.
/// The web's Settings › Profile is the same page (web/settings.cases.json).
struct ProfileView: View {
    @EnvironmentObject var store: Store
    @State private var error: String?
    @State private var nameDraft = ""
    @FocusState private var nameFocused: Bool
    private typealias P = SettingsTree.Profile

    var body: some View {
        Form {
            Section {
                // The person's own name (POST /api/settings/name), saved when the field is left or on Return.
                LabeledContent(tr(P.name)) {
                    TextField(tr("Add your name"), text: $nameDraft)
                        .multilineTextAlignment(.trailing)
                        .textContentType(.name)
                        .submitLabel(.done)
                        .focused($nameFocused)
                        .onSubmit { Task { await saveName() } }
                        .disabled(store.api == nil)
                }
                // The person's picture, alone or on a shared server (the web's Profile picture row).
                ProfilePictureRow { error = $0 }
                if let me = store.me, me.multiplayer, let who = me.person ?? me.name {
                    LabeledContent(tr(P.signedInAs), value: me.admin == true ? tr("{name} · admin", ["name": who]) : who)
                }
            } footer: {
                Text(error ?? tr("Your name is what agents call you. On all your devices."))
            }
        }
        .navigationTitle(tr(SettingsTree.profileLabel))
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { nameDraft = store.me?.shownName ?? "" }
        // The page opened before the server said who the phone is (or the name changed elsewhere): the field follows,
        // unless the person is typing in it.
        .onChange(of: store.me?.shownName) { _, name in if !nameFocused { nameDraft = name ?? "" } }
        .onChange(of: nameFocused) { _, focused in if !focused { Task { await saveName() } } }
    }

    /// Saves the name when it changed; a refused name (empty, two lines, another person's) goes back with the server's words.
    private func saveName() async {
        let next = nameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let api = store.api, !next.isEmpty, next != store.me?.shownName else { return }
        error = nil
        do {
            store.me?.name = try await api.setName(next)
        } catch {
            nameDraft = store.me?.shownName ?? ""
            self.error = error.localizedDescription
        }
    }
}

/// Settings › Notifications: this phone's push (the main switch, its state, a test), the sound when a task needs you,
/// then one switch per kind that reaches it. The web's Settings › Notifications has the browser's own switches in the same place
/// (web/settings.cases.json).
struct NotificationsView: View {
    @EnvironmentObject var store: Store
    @ObservedObject private var push = Push.shared
    @State private var testResult: String?
    @State private var soundOn = PushSound.loadFull().on
    @State private var soundPick = PushSound.loadFull().pick
    @State private var soundFile = PushSound.loadFull().file
    @State private var sharedSounds: [SharedSound] = []
    @State private var pickingSound = false
    @State private var soundBusy = false
    @State private var soundNote: String?
    private typealias N = SettingsTree.Notifications

    private var pickedShared: SharedSound? { sharedSounds.first { $0.id == soundPick } }

    var body: some View {
        Form {
            Section {
                Toggle(tr(N.notifications), isOn: Binding(get: { push.enabled && push.permission != .denied }, set: { on in
                    if on && push.permission == .denied {
                        if let u = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(u) }
                    } else {
                        testResult = nil
                        Task { await push.setEnabled(on) }
                    }
                }))
                .tint(Palette.live) // the global tint (ink) is near white in dark mode: the white knob would vanish
                if let problem = pushProblem { LabeledContent(tr("Status"), value: problem) }
                if push.permission == .denied {
                    Button(tr("Open iOS Settings")) { if let u = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(u) } }
                } else if push.enabled && !push.buildHasNoPush {
                    Button(tr("Send a test notification")) { Task { testResult = await push.test() } }
                }
            } header: { Text(tr(N.notifications)) } footer: {
                Text(testResult ?? (push.buildHasNoPush
                    ? tr("This build of the app has no push notifications (it was built without a paid Apple developer team). Everything else works: open the app to see what needs you. For push, build it with a paid team and give Dreamshift an Apple push key (docs/iphone.md).")
                    : push.serverReady == false && push.enabled
                    ? tr("Dreamshift cannot reach this phone: it has no Apple push key for this app and its push relay is off or not reachable. Its admin adds a key with scripts/push-key.sh or leaves TASKDESK_PUSH_RELAY on (docs/iphone.md). Open the app to see what needs you.")
                    : push.enabled ? tr("A tap opens the chat or the request.") : tr("Off: Dreamshift sends this {device} no notifications. Requests for your computer and protected accounts still wait in the app.", ["device": Device.name])))
            }
            if push.enabled && push.permission != .denied && !push.buildHasNoPush {
                // Sound when a task needs you, like the web's switch and Sound picker (PushSound.swift): picking plays it.
                Section {
                    Toggle(tr(N.sound), isOn: Binding(get: { soundOn }, set: { on in
                        soundOn = on
                        PushSound.save(on: on, pick: soundPick, sharedFile: soundFile)
                    }))
                    .tint(Palette.live)
                    if soundOn {
                        Picker(tr("Sound"), selection: Binding(get: { soundPick }, set: { id in pickSound(id) })) {
                            ForEach(PushSound.builtins, id: \.self) { id in Text(PushSound.name(id)).tag(id) }
                            ForEach(sharedSounds) { s in Text(s.name).tag(s.id) }
                            Text(PushSound.name(PushSound.system)).tag(PushSound.system)
                        }
                        .disabled(soundBusy)
                        if store.api != nil && !(store.pairing?.isDemo ?? false) {
                            Button(tr("Add a sound…")) { pickingSound = true }
                                .disabled(soundBusy)
                            if let cur = pickedShared, cur.removable == true {
                                Button(tr("Remove this sound for everyone"), role: .destructive) {
                                    Task { await removeSound(cur) }
                                }
                                .disabled(soundBusy)
                            }
                        }
                    }
                } footer: {
                    Text(soundNote ?? tr("Plays on a chat's notification, also while the app is open. System sound: this device's own. This device only."))
                }
                Section {
                    ForEach(Push.kinds) { k in
                        Toggle(isOn: Binding(get: { !push.off.contains(k.id) }, set: { on in Task { await push.setKind(k.id, on: on) } })) {
                            HStack(alignment: .firstTextBaseline, spacing: 10) {
                                kindMark(k.id)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(k.title)
                                    Text(k.detail).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                        .tint(Palette.live)
                    }
                } header: { Text(tr(N.reaches)) } footer: {
                    Text(tr("What you turn off still waits in the app. This device only."))
                }
            }
        }
        .navigationTitle(tr(SettingsTree.entry("notifications").key))
        .navigationBarTitleDisplayMode(.inline)
        .task {
            await push.refreshPermission()
            await loadSharedSounds()
        }
        .fileImporter(isPresented: $pickingSound, allowedContentTypes: [.audio]) { result in
            if case .success(let url) = result { Task { await uploadSound(url) } }
        }
    }

    private static let markKind: [String: StatusKind] = ["question": .ask, "approval": .approve, "done": .done, "problem": .failed, "reminder": .later, "todo": .todo]
    /// The mark a chat of this kind carries in the list (ChatMark; web Settings.tsx KIND_MARK): a plug for logins.
    @ViewBuilder private func kindMark(_ id: String) -> some View {
        if let kind = Self.markKind[id] {
            StatusMark(kind, size: .inline)
        } else {
            Image(systemName: "powerplug").foregroundStyle(Palette.inkMuted).frame(width: 20, height: 20).accessibilityHidden(true)
        }
    }

    @MainActor private func loadSharedSounds() async {
        guard let api = store.api, store.pairing?.isDemo != true else { return }
        if let list = try? await api.sounds() {
            sharedSounds = list
            if PushSound.isShared(soundPick) && !list.contains(where: { $0.id == soundPick }) {
                SharedSounds.remove(soundPick)
                soundPick = PushSound.fallback
                soundFile = nil
                PushSound.save(on: soundOn, pick: soundPick)
            }
        }
    }

    @MainActor private func pickSound(_ id: String) {
        soundNote = nil
        if !PushSound.isShared(id) {
            soundPick = id
            soundFile = nil
            PushSound.save(on: soundOn, pick: id)
            PushSound.preview(id)
            return
        }
        guard let api = store.api else { return }
        soundPick = id
        soundBusy = true
        Task {
            defer { soundBusy = false }
            do {
                let file = try await SharedSounds.ensure(id, api: api)
                soundFile = file
                PushSound.save(on: soundOn, pick: id, sharedFile: file)
                PushSound.preview(id, sharedFile: file)
            } catch {
                soundNote = error.localizedDescription
            }
        }
    }

    @MainActor private func uploadSound(_ url: URL) async {
        guard let api = store.api else { return }
        soundNote = nil
        soundBusy = true
        defer { soundBusy = false }
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        do {
            let data = try Data(contentsOf: url)
            if data.count > SharedSounds.maxBytes {
                soundNote = tr("That file is {size} KB; a sound can be at most {max} KB.", [
                    "size": String(Int((Double(data.count) / 1000.0).rounded())),
                    "max": String(SharedSounds.maxBytes / 1000),
                ])
                return
            }
            let added = try await api.addSound(data, name: url.lastPathComponent)
            let file = try SharedSounds.save(id: added.id, bytes: data)
            sharedSounds.append(added)
            soundPick = added.id
            soundFile = file
            PushSound.save(on: soundOn, pick: added.id, sharedFile: file)
            PushSound.preview(added.id, sharedFile: file)
            soundNote = tr("“{name}” plays when a chat needs you, and everyone on this Dreamshift can pick it now.", ["name": added.name])
        } catch {
            soundNote = error.localizedDescription
        }
    }

    @MainActor private func removeSound(_ sound: SharedSound) async {
        guard let api = store.api else { return }
        soundNote = nil
        soundBusy = true
        defer { soundBusy = false }
        do {
            try await api.removeSound(sound.id)
            SharedSounds.remove(sound.id)
            sharedSounds.removeAll { $0.id == sound.id }
            if soundPick == sound.id {
                soundPick = PushSound.fallback
                soundFile = nil
                PushSound.save(on: soundOn, pick: soundPick)
            }
        } catch {
            soundNote = error.localizedDescription
        }
    }

    /// Only what needs saying next to the switch (nil: all fine).
    private var pushProblem: String? {
        switch push.permission {
        case .denied: return tr("Off in iOS Settings")
        case .notDetermined: return push.enabled ? tr("Not asked yet") : nil
        default:
            if !push.enabled { return nil }
            if push.buildHasNoPush { return tr("Not in this build") }
            if let p = push.problem { return tr("No push: {problem}", ["problem": p]) }
            if push.serverReady == false { return tr("Dreamshift has no push key") }
            return nil
        }
    }
}

/// Settings › App: the app itself, in the spec's blocks (SettingsTree.App): its language and Developer tools (the
/// switch, FeatureSwitch), Links (where they open), This device (how this phone feels: a new switch of that kind goes
/// here and into the spec) and Help (the welcome tour, the privacy policy).
struct AppView: View {
    @EnvironmentObject var store: Store
    @ObservedObject private var l10n = L10n.shared
    @AppStorage(Store.chatFullscreenKey) private var chatFullscreen = false
    @AppStorage(AppTheme.key) private var appThemeRaw = AppTheme.system.rawValue
    @AppStorage(LinkOpening.whereKey) private var linksWhere = ""
    @AppStorage(Haptics.key) private var haptics = true
    @AppStorage(SideHide.key) private var hiddenSectionsRaw = ""
    @State private var showTour = false
    @State private var error: String?
    /// Agents may use the clipboard: the person's own, read from /api/settings/personal; nil until read (or an older server).
    @State private var clipboard: Bool?
    private typealias A = SettingsTree.App

    var body: some View {
        Form {
            Section {
                Picker(tr(A.language), selection: Binding(get: { l10n.lang }, set: { l in Task { await setLanguage(l) } })) {
                    Text("English").tag(Lang.en) // i18n-ignore: a language's own name, the same in every language
                    Text("Deutsch").tag(Lang.de) // i18n-ignore
                    Text("Español").tag(Lang.es) // i18n-ignore
                    Text("Français").tag(Lang.fr) // i18n-ignore
                }
                Picker(tr(A.appearance), selection: Binding<AppTheme>(get: { AppTheme(rawValue: appThemeRaw) ?? .system }, set: { appThemeRaw = $0.rawValue })) {
                    Text(tr("System")).tag(AppTheme.system)
                    Text(tr("Light")).tag(AppTheme.light)
                    Text(tr("Dark")).tag(AppTheme.dark)
                }
                if store.pairing != nil, store.pairing?.isDemo != true { FeatureSwitch(id: "developer") }
                // clipboard_set (server/clipboard.ts): on all the person's devices; this phone copies while the app is open.
                if let on = clipboard {
                    Toggle(tr(A.clipboard), isOn: Binding(get: { on }, set: { v in Task { await setClipboard(v) } }))
                        .tint(Palette.live)
                }
            } footer: {
                Text(error ?? tr("Language: on all your devices."))
            }
            Section {
                ForEach(SideRow.sidebarGroup) { row in
                    Toggle(tr(row.label), isOn: Binding(
                        get: { SideHide.isShown(SideHide.read(hiddenSectionsRaw), row) },
                        set: { on in
                            hiddenSectionsRaw = SideHide.encode(SideHide.set(SideHide.read(hiddenSectionsRaw), row, hide: !on))
                        }
                    ))
                    .tint(Palette.live)
                }
            } header: { Text(tr(A.sidebar)) } footer: {
                Text(tr("These switches control which sections appear on this device."))
            }
            Section {
                // The web's choices (Ask each time, Server browser) plus the phone's two; the server browser only where
                // there is one (LinkOpening.hasServerBrowser).
                Picker(tr(A.openLinks), selection: Binding<LinkOpening.Where>(get: { LinkOpening.Where(rawValue: linksWhere) ?? LinkOpening.stored() }, set: { LinkOpening.set($0); linksWhere = $0.rawValue })) {
                    Text(tr("Ask each time")).tag(LinkOpening.Where.ask)
                    if store.hasBrowser || LinkOpening.stored() == .server { Text(tr("Server browser")).tag(LinkOpening.Where.server) }
                    Text(tr("In the app")).tag(LinkOpening.Where.app)
                    Text(tr("In your browser")).tag(LinkOpening.Where.browser)
                }
            } header: { Text(tr(A.links)) } footer: {
                Text(tr("Where a link on a card or in a message opens; hold a link to open it another way once. This device only."))
            }
            Section {
                Toggle(tr(A.fullWidth), isOn: $chatFullscreen)
                    .tint(Palette.live)
                Toggle(tr(A.haptics), isOn: $haptics)
                    .tint(Palette.live)
            } header: { Text(tr(A.thisDevice)) } footer: {
                Text(tr("Full width: on a wide screen a chat opens over the whole width. This device only."))
            }
            Section {
                Button { showTour = true } label: { Label(tr(A.welcomeTour), systemImage: "hand.wave") }
                Link(destination: Privacy.url) { Label(tr(A.privacy), systemImage: "hand.raised") }
            } header: { Text(tr(A.help)) }
            if let api = store.api, !api.pairing.isDemo {
                Section(tr(A.advanced)) {
                    FeatureSwitch(id: "inbox")
                    if store.inboxOn { UndoSendPicker(api: api) }
                }
            }
        }
        .navigationTitle(tr(SettingsTree.entry("app").key))
        .navigationBarTitleDisplayMode(.inline)
        .fullScreenCover(isPresented: $showTour) { OnboardingView(replay: true) { showTour = false }.environmentObject(store) }
        .task {
            guard store.pairing?.isDemo != true else { return }
            clipboard = (try? await store.api?.personalSettings())?.clipboard
        }
    }

    /// Instant: the switch moves at once; a failed call moves it back and shows the error.
    private func setClipboard(_ on: Bool) async {
        guard let api = store.api, let before = clipboard else { return }
        clipboard = on
        error = nil
        do {
            clipboard = try await api.setClipboard(on: on)
        } catch {
            clipboard = before
            self.error = error.localizedDescription
        }
    }

    /// The app's language, the person's own setting on the server (the same as the web's). Instant: the app switches
    /// at once; a failed call switches it back and shows the error.
    private func setLanguage(_ next: Lang) async {
        let before = l10n.lang
        guard next != before else { return }
        error = nil
        L10n.shared.set(next)
        store.me?.language = next.rawValue
        guard let api = store.api, store.me != nil else { return }
        do {
            try await api.setLanguage(next.rawValue)
        } catch {
            L10n.shared.set(before)
            store.me?.language = before.rawValue
            self.error = error.localizedDescription
        }
    }
}

/// Settings › Chats: how the task list, Needs you and new tasks act, on one page. Its groups and rows are the spec's
/// (SettingsTree.Behavior, web/settings.cases.json); a new switch of that kind goes here and into the spec. How this
/// phone itself feels (screen, touch, links) is Settings › App.
struct BehaviorView: View {
    @EnvironmentObject var store: Store
    @AppStorage(Store.autoNextKey) private var autoNext = false
    @State private var chipError: String?
    @State private var stepsError: String?
    @State private var namesError: String?
    /// The person's own switches on the server (urgency, Bots, only my tasks, default folder, follow-ups, runs).
    @State private var personal: PersonalSettings?
    @State private var personalError: String?
    private typealias B = SettingsTree.Behavior

    var body: some View {
        Form {
            Section {
                if store.me != nil {
                    Toggle(tr(B.workingSeparately), isOn: Binding(get: { store.me?.workingChip == true }, set: { on in Task { await setWorkingChip(on: on) } }))
                        .tint(Palette.live)
                }
                if personal != nil {
                    Toggle(tr(B.showBots), isOn: personalBinding(\.bots, "bots"))
                        .tint(Palette.live)
                    // Only on a shared server, where the list has a Mine / Everyone switch.
                    if store.me?.multiplayer == true {
                        Toggle(tr(B.onlyMine), isOn: personalBinding(\.onlyMine, "onlyMine"))
                            .tint(Palette.live)
                    }
                }
            } header: { Text(tr(B.taskList)) } footer: {
                Text(chipError ?? tr("Working separately: a list of their own next to Needs you. Bots: off hides them for you, your Bots keep waking up. Only my chats: no Mine / Everyone switch. On all your devices."))
            }
            // "Steps in the chat" (web/turnfold.ts): an older server does not send it, then the section stays hidden.
            if let mode = store.me?.chatSteps {
                Section {
                    Picker(tr(B.chatSteps), selection: Binding(get: { ChatSteps(rawValue: mode) ?? .fold }, set: { m in Task { await setChatSteps(m) } })) {
                        ForEach(ChatSteps.allCases, id: \.self) { Text(tr($0.label)).tag($0) }
                    }
                } header: { Text(tr(B.inChat)) } footer: {
                    Text(stepsError ?? tr("How much of the agent's work the chat shows: a finished turn as one line, every step, or only messages and cards"))
                }
            }
            Section {
                if personal != nil {
                    Toggle(tr(B.sortByUrgency), isOn: personalBinding(\.smartOrder, "smartOrder"))
                        .tint(Palette.live)
                }
                Toggle(tr(B.nextTask), isOn: $autoNext)
                    .tint(Palette.live)
                if personal != nil {
                    Toggle(tr(B.quietFyi), isOn: personalBinding(\.quietFyi, "quietFyi"))
                        .tint(Palette.live)
                }
            } header: { Text(tr(B.needsYou)) } footer: {
                Text(personalError ?? tr("Urgency: the most important chats in Needs you come first. Next chat: after a decision, the next chat that needs you opens by itself; this device only. Runs: a scheduled run or a Bot's wake-up with only a low-impact report goes back to Scheduled or Bots; the report stays in its chat."))
            }
            if personal != nil || store.me?.namesInAppLanguage != nil {
                Section {
                    if let p = personal {
                        DefaultFolderRow(value: p.defaultFolder) { path in Task { await setPersonal("defaultFolder", path.map { $0 as Any } ?? NSNull()) } }
                        Toggle(tr(B.sameTask), isOn: personalBinding(\.sameTask, "sameTask"))
                            .tint(Palette.live)
                    }
                    if let on = store.me?.namesInAppLanguage {
                        Toggle(tr(B.namesInAppLanguage), isOn: Binding(get: { on }, set: { v in Task { await setNamesInAppLanguage(v) } }))
                            .tint(Palette.live)
                    }
                } header: { Text(tr(B.newTasks)) } footer: {
                    Text(namesError ?? tr("Default folder: new chats with the Automatic folder start here when your message names no project. Follow-ups: agents start no new chat for a follow-up and propose no splits. On all your devices."))
                }
            }
        }
        .navigationTitle(tr(SettingsTree.entry("behavior").key))
        .navigationBarTitleDisplayMode(.inline)
        .task {
            personal = try? await store.api?.personalSettings()
            if let p = personal, p != store.personal { store.personal = p }
        }
    }

    /// A switch of the person's own settings: moves at once, a failed call moves it back and shows the error.
    private func personalBinding(_ path: WritableKeyPath<PersonalSettings, Bool>, _ key: String) -> Binding<Bool> {
        Binding(get: { personal?[keyPath: path] ?? false }, set: { on in Task { await setPersonal(key, on, path: path) } })
    }

    /// The switches whose change the toast offers to undo, as on the web (App.tsx `record`): key → the switch's name.
    private static let undoable = ["smartOrder": "Sort by urgency"] // i18n-ignore: tr() where shown

    /// `record`: offer Undo in the toast (not for the Undo itself).
    private func setPersonal(_ key: String, _ value: Any, path: WritableKeyPath<PersonalSettings, Bool>? = nil, record: Bool = true) async {
        guard let api = store.api, let before = personal else { return }
        if let path, let on = value as? Bool { personal?[keyPath: path] = on }
        personalError = nil
        do {
            let p = try await api.setPersonal(key, value)
            personal = p
            // The list applies them at once (urgency order, Only my tasks, Developer: ListSettings).
            store.personal = p
            if record, let path, let on = value as? Bool, let name = Self.undoable[key] {
                store.show(tr(on ? "{name} on" : "{name} off", ["name": tr(name)]), undo: { Task { await setPersonal(key, !on, path: path, record: false) } }, reopen: nil)
            }
            // The Bots section comes and goes with caps.bots: read what the server answers for this phone again.
            if key == "bots" || key == "onlyMine" { await store.loadMe() }
        } catch {
            personal = before
            personalError = error.localizedDescription
        }
    }

    /// "Steps in the chat", the person's own setting on the server. Instant like the language: a failed call moves it back.
    private func setChatSteps(_ next: ChatSteps) async {
        guard let api = store.api, let before = store.me?.chatSteps, next.rawValue != before else { return }
        let beforeSet = store.me?.chatStepsSet
        stepsError = nil
        store.me?.chatSteps = next.rawValue
        store.me?.chatStepsSet = next.rawValue
        do {
            store.me?.chatSteps = try await api.setChatSteps(next.rawValue)
        } catch {
            store.me?.chatSteps = before
            store.me?.chatStepsSet = beforeSet
            stepsError = error.localizedDescription
        }
    }

    /// Instant: the switch moves at once; a failed call moves it back and shows the error.
    private func setWorkingChip(on: Bool) async {
        guard let api = store.api, let before = store.me?.workingChip else { return }
        store.me?.workingChip = on
        chipError = nil
        do {
            store.me?.workingChip = try await api.setWorkingChip(on: on)
        } catch {
            store.me?.workingChip = before
            chipError = error.localizedDescription
        }
    }

    /// Instant like setWorkingChip.
    private func setNamesInAppLanguage(_ on: Bool) async {
        guard let api = store.api, let before = store.me?.namesInAppLanguage else { return }
        store.me?.namesInAppLanguage = on
        namesError = nil
        do {
            store.me?.namesInAppLanguage = try await api.setNamesInAppLanguage(on: on)
        } catch {
            store.me?.namesInAppLanguage = before
            namesError = error.localizedDescription
        }
    }
}

/// Settings › Voice: the Voice input switch (on all the person's devices), then who makes the final text of a dictation
/// (this phone's Apple speech to text, or the server's speech service as on the web: VoiceSpeech.swift), a test with
/// its details, the languages, the quick preview while you speak (this phone's own), the dictionary, the snippets and
/// Advanced.
struct VoiceView: View {
    @EnvironmentObject var store: Store
    @ObservedObject private var liveText = LiveText.shared
    @AppStorage(SpeechToText.key) private var speechToText = SpeechToText.standard
    /// The person's choices and the server's speech service (GET /api/speech; /api/speech/prefs on an older server).
    @StateObject private var speech = VoiceSpeech()
    @State private var voiceError: String?
    @State private var askGemini: SpeechStatus.Cloud?
    private typealias V = SettingsTree.Voice
    private var onDevice: Bool { speechToText == SpeechToText.device && SpeechToText.deviceAvailable }

    var body: some View {
        Form {
            Section {
                if store.me != nil {
                    Toggle(tr(V.voiceInput), isOn: Binding(get: { store.me?.voice != false }, set: { on in Task { await setVoice(on: on) } }))
                        .tint(Palette.live)
                }
                if speech.status != nil {
                    NavigationLink {
                        SpeechServiceView(speech: speech)
                    } label: {
                        LabeledContent(tr(V.transcribeWith), value: onDevice ? tr("This {device} (Apple, on device)", ["device": Device.name]) : speech.summary)
                    }
                    if !onDevice && speech.recommend { SpeechRecommend(speech: speech, pick: useGemini).font(.footnote).foregroundStyle(.secondary) }
                } else {
                    Picker(tr(V.transcribeWith), selection: $speechToText) {
                        Text(Host.isServer ? tr("Dreamshift (server)") : tr("Dreamshift (your computer)")).tag(SpeechToText.taskdesk)
                        Text(SpeechToText.deviceAvailable ? tr("This {device} (Apple, on device)", ["device": Device.name]) : tr("This {device} · Needs iOS 26", ["device": Device.name])).tag(SpeechToText.device)
                    }
                    .disabled(!SpeechToText.deviceAvailable)
                }
                DictationTestRow(cleanup: speech.prefs?.cleanup?.on ?? true)
                if let prefs = speech.prefs {
                    NavigationLink {
                        DictationLanguagesView(appLanguage: speech.appLanguage, offered: speech.offered(prefs.languages), languages: Binding(get: { speech.prefs?.languages ?? [] }, set: { speech.prefs?.languages = $0 }))
                    } label: {
                        LabeledContent(tr(V.languages), value: DictationLanguagesView.summary(prefs.languages, app: speech.appLanguage))
                    }
                }
                Picker(tr(V.liveText), selection: $liveText.language) { ForEach(LiveText.languages, id: \.id) { Text($0.name).tag($0.id) } }
            } footer: {
                Text(voiceError ?? speech.error ?? [onDevice ? nil : speech.alert, note].compactMap { $0 }.joined(separator: "\n\n"))
            }
            if speech.prefs != nil {
                DictionarySection(words: Binding(get: { speech.prefs?.words ?? [] }, set: { speech.prefs?.words = $0 }))
                SnippetsSection(snippets: Binding(get: { speech.prefs?.snippets ?? [] }, set: { speech.prefs?.snippets = $0 }))
                VoiceAdvancedSection(speech: speech)
            }
        }
        .navigationTitle(tr(SettingsTree.entry("voice").key))
        .navigationBarTitleDisplayMode(.inline)
        .task { await speech.load(store.api) }
        .onDisappear { speech.stop() }
        .sheet(item: $askGemini) { c in
            SpeechKeySheet(cloud: c, url: "", picking: true) { text in
                speech.note = text
                speechToText = SpeechToText.taskdesk
                Task { await speech.save(["engine": "cloud", "cloud": ["provider": c.id]]) }
            }
            .environmentObject(store)
        }
    }

    /// "Use Gemini": its key first when it has none (the switch happens once the key works), else switch at once.
    private func useGemini() {
        guard let s = speech.status, let c = s.cloud.first(where: { $0.id == VoiceSpeech.recommendedCloud }) else { return }
        if !c.hasKey && s.keysHere { askGemini = c; return }
        speechToText = SpeechToText.taskdesk
        Task { await speech.save(["engine": "cloud", "cloud": ["provider": c.id]]) }
    }

    /// The footer: what each row does, and the scope.
    private var note: String {
        let s = tr("Voice input: the mic in the reply box and in New chat. On all your devices.") + " " + tr("Speech service: who makes the final text. On this {device}, Apple's speech to text makes it and Dreamshift gets only the text; voice messages are always transcribed by Dreamshift. Live text: a quick preview in this language while you speak. This device only.", ["device": Device.name])
        return SpeechToText.deviceAvailable ? s : s + " " + tr("Needs iOS 26.")
    }

    /// Instant: the switch moves at once; a failed call moves it back and shows the error.
    private func setVoice(on: Bool) async {
        guard let api = store.api, store.me != nil else { return }
        let before = store.me?.voice
        store.me?.voice = on
        voiceError = nil
        do {
            store.me?.voice = try await api.setVoice(on: on)
        } catch {
            store.me?.voice = before
            voiceError = error.localizedDescription
        }
    }
}

/// The privacy policy's address (the same page as Android's ui/Privacy.kt and the website's privacy.html).
enum Privacy {
    static let url = URL(string: "https://dreamshift.dev/privacy.html")!
}
