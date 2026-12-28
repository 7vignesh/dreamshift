import BackgroundTasks
import Combine
import SwiftUI
import UIKit

@main
struct DreamshiftApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    /// The app's Store. Held, not observed: the root (`RootView`) reads only whether the app is paired, so a change of
    /// the list never runs this body again (its sheets, alerts and the link action). Made in `init`, after the keys
    /// are migrated.
    @State private var store: Store
    // The app's language (I18n.swift): a change draws every view again in the new language.
    @ObservedObject private var l10n = L10n.shared
    // Settings › App › Appearance (Theme.swift): light, dark or the system's look, per device.
    @AppStorage(AppTheme.key) private var appThemeRaw = AppTheme.system.rawValue
    private var appTheme: AppTheme { AppTheme(rawValue: appThemeRaw) ?? .system }
    @Environment(\.scenePhase) private var phase
    @State private var offer: Pairing?
    /// A join with a computer's code (opened from the Camera app) that failed: its error.
    @State private var joinError: String?
    @State private var code: CodeLink?
    /// The Store polls (started on `.active` after the background, stopped only in the background).
    @State private var running = false
    /// When the app went into the background (nil: it was not, since the last start).
    @State private var leftAt: Date?

    init() {
        KeychainNames.migrate()  // before anything reads a key: older builds named the items differently
        Servers.migrate()  // the one pairing of older builds becomes the first saved server (Servers.swift)
        if let id = Servers.currentId { PwShared.adoptPage(id) }  // AutoFill's vaults as last seen are the current server's
        URLProtocol.registerClass(DemoURLProtocol.self) // the demo's calls through URLSession.shared too (push, vault)
        PerfMetrics.start() // MetricKit's daily numbers and hang stacks, kept for a bug report (Perf.swift)
        _ = SettingsAsk.since // an agent's Settings pages count from the first start, before any chat opens (SettingsAsk.swift)
        #if DEBUG
        // Simulator walkthroughs: `-demoPair taskdesk://pair?…` pairs straight with a local test server, without the
        // alert (debug builds only, Pairing.harnessLink).
        if let s = UserDefaults.standard.string(forKey: "demoPair"), let url = URL(string: DeepLink.canonical(s)), let p = Pairing.harnessLink(url) ?? Pairing.from(url: url) { p.save() }
        // `-demoApp 1`: the built-in demo ("Try the demo"), so screenshots need no Dreamshift of their own.
        if UserDefaults.standard.bool(forKey: "demoApp") { Demo.reset(); Demo.pairing.save() }
        #endif
        let store = Store()
        _store = State(initialValue: store)
        // A start: the Dreamshift network's node starts now, while the first screen is built, not with the first
        // request after it (the saved list shows meanwhile; Store.loadSaved). The requests then wait for this start.
        if let server = store.pairing?.mesh { Task.detached(priority: .userInitiated) { _ = try? await MeshNet.ensure(server) } }
    }

    var body: some Scene {
        WindowGroup {
            RootView(store: store)
            .environmentObject(store)
            .id(l10n.lang)
            .environment(\.locale, l10n.locale)
            .preferredColorScheme(appTheme.colorScheme)
            .tint(Palette.ink)
            .toggleStyle(LiveSwitchStyle())
            // Every link (cards, messages): Safari, or Safari's in-app view when Settings › App › Links says so.
            .environment(\.openURL, RootLinks.open)
            .onOpenURL { opened in
                // `dreamshift://` (the new name) is the same link as `taskdesk://`: every check below sees that form.
                let url = DeepLink.canonical(opened)
                // otpauth://: a verification code to keep (a site's QR code, iOS's "Set Up Verification Codes Using").
                if url.scheme?.lowercased() == "otpauth" {
                    if store.pairing != nil { code = CodeLink(url: url.absoluteString) }
                    return
                }
                // A share link (`taskdesk://netshare/<id>`, the older `taskdesk://share/<id>`; NetLinks): the shared
                // page in the preview. The share extension's `taskdesk://share?id=…` has no id in its path: below.
                if url.scheme?.lowercased() == "taskdesk", case .share = NetLinks.route(url.absoluteString, .none) {
                    if store.pairing != nil { NetOpen.open(url.absoluteString) }
                    return
                }
                // The share sheet's Dreamshift (DreamshiftShare): New task with what was shared.
                if url.scheme?.lowercased() == "taskdesk", url.host == "share" {
                    store.takeShared(id: URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "id" }?.value)
                    return
                }
                // Every Dreamshift code: a phone code, a computer's join code (Store.join asks for the token). An old
                // pairing link (taskdesk://pair) says how to get a phone code instead.
                if Pairing.isOldCode(url) { joinError = Pairing.oldCodeText; return }
                offer = Pairing.from(url: url)
            }
            .sheet(item: $code) { c in
                if let link = PwOtpLink(c.url) { AddCodeSheet(link: link).environmentObject(store) }
                else { BadCodeLink() }
            }
            .alert(tr("Cannot connect"), isPresented: Binding(get: { joinError != nil }, set: { if !$0 { joinError = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(joinError ?? "")
            }
            .alert(tr("Connect to this Dreamshift?"), isPresented: Binding(get: { offer != nil }, set: { if !$0 { offer = nil } }), presenting: offer) { p in
                Button(tr("Connect")) {
                    if p.needsToken {
                        Task { do { try await store.join(p) } catch { joinError = error.localizedDescription } }
                    } else {
                        store.pair(p)
                    }
                }
                Button(tr("Cancel"), role: .cancel) {}
            } message: { p in
                Text(tr("Dreamshift at {address}. Connect only to your own Dreamshift or your team's server.", ["address": p.label]))
            }
            .onChange(of: phase, initial: true) { _, p in
                switch p {
                case .active:
                    // A share the extension could not open the app for: it waits in the App Group.
                    store.takeShared()
                    // Back from `.inactive` only (Control Center, Face ID, the app switcher): nothing was stopped, so
                    // nothing starts again.
                    if running { return }
                    running = true
                    // A short look at another app: the connections and who the phone is are still good (Store.start).
                    let quick = leftAt.map { Date().timeIntervalSince($0) < Store.quickReturn } ?? false
                    leftAt = nil
                    WarmNetwork.back()
                    MeshNet.cameToFront()
                    store.start(quick: quick)
                    if let p = store.pairing, !p.isDemo {
                        // The approval poll reads the open requests at once; the Mac's logins key check after a real stay away.
                        if !quick { Task { await Push.shared.checkVault() } }
                        ApprovalCenter.shared.start()
                    }
                    #if DEBUG
                    // Simulator shots on the in-app demo (`-demoInApp 1 -demoApproval …`, SHOTS_ONLY=store): the sample request.
                    if store.pairing?.isDemo != false, UserDefaults.standard.string(forKey: "demoApproval") != nil { ApprovalCenter.shared.start() }
                    #endif
                    LiveText.removeOldModel()
                    #if DEBUG
                    Dictation.runDemoIfRequested()
                    #endif
                case .background:
                    running = false
                    leftAt = Date()
                    store.stop()
                    ApprovalCenter.shared.stop()
                    // The Dreamshift network's node ends in the background (the next request starts it again), after
                    // a short while: a quick look at another app comes back to a running node and a current list.
                    WarmNetwork.leave()
                    BackgroundRefresh.schedule()
                default:
                    break // `.inactive`: the app is still on screen (a sheet of iOS over it); the polls go on
                }
            }
        }
    }
}

/// The welcome screen or the task list: it follows only whether the app is paired (and in the demo), not every change of the Store.
struct RootView: View {
    let store: Store
    @State private var paired: Bool
    @State private var inDemo: Bool

    @MainActor init(store: Store) {
        self.store = store
        let isPaired = store.pairing != nil
        // Fresh installs with no saved pairing start directly as Dreamshift without playing the v0.6.0 rebrand reveal.
        if !isPaired && !BrandIcon.isRevealedLocally { BrandIcon.isFreshInstall = true }
        _paired = State(initialValue: isPaired)
        _inDemo = State(initialValue: store.pairing?.isDemo == true)
    }

    private var showDemoBar: Bool { LeaveDemoBar.wanted(inDemo: inDemo) }

    var body: some View {
        Group {
            if paired {
                TaskListView().modifier(OnboardingGate(store: store)).modifier(BrandRevealGate(store: store))
            } else {
                SetupWizardView()
            }
        }
        .onReceive(store.$pairing.map { $0 != nil }.removeDuplicates()) { p in if p != paired { paired = p } }
        .onReceive(store.$pairing.map { $0?.isDemo == true }.removeDuplicates()) { d in if d != inDemo { inDemo = d } }
        .onChange(of: showDemoBar, initial: true) { _, shown in
            DemoBarOverlay.shared.set(shown: shown) { store.unpair() }
        }
        // A new server's setup that was being watched goes on (Create my server, CreateServer.swift).
        .task { PhoneSetupEngine.resumeIfWatching() }
    }
}

/// Docks `LeaveDemoBar` at the bottom of the main `UIWindow` and raises `rootViewController.additionalSafeAreaInsets.bottom`
/// without wrapping `TaskListView()` in a SwiftUI container (keeping `UITabBarController` and `EdgeSwipeBack` hoisted).
@MainActor
final class DemoBarOverlay {
    static let shared = DemoBarOverlay()
    static let barHeight: CGFloat = 44

    private var container: DemoBarContainerView?
    private var host: UIHostingController<LeaveDemoBar>?
    private var heightConstraint: NSLayoutConstraint?
    private weak var insetRoot: UIViewController?
    private var attachTask: Task<Void, Never>?
    private var onLeave: () -> Void = {}

    func set(shown: Bool, onLeave: @escaping () -> Void) {
        self.onLeave = onLeave
        attachTask?.cancel()
        attachTask = nil
        // iOS 26.1 and later: the strip sits in the tab bar's own accessory slot instead (DemoTabAccessory).
        guard shown, !LeaveDemoBar.inTabAccessory else {
            teardown()
            return
        }
        if attachNow() { return }
        attachTask = Task { @MainActor [weak self] in
            for _ in 0..<40 {
                if Task.isCancelled { return }
                try? await Task.sleep(for: .milliseconds(50))
                if self?.attachNow() == true { return }
            }
        }
    }

    private func attachNow() -> Bool {
        guard let window = mainWindow(), let root = window.rootViewController else { return false }
        if insetRoot !== root {
            insetRoot?.additionalSafeAreaInsets.bottom = 0
            insetRoot = root
        }
        if root.additionalSafeAreaInsets.bottom != Self.barHeight {
            root.additionalSafeAreaInsets.bottom = Self.barHeight
        }
        let bottom = window.safeAreaInsets.bottom
        if let container, container.window === window, let host {
            host.rootView = LeaveDemoBar(bottomInset: bottom, onLeave: onLeave)
            heightConstraint?.constant = Self.barHeight + bottom
            window.bringSubviewToFront(container)
            return true
        }
        detachViews()
        let hc = UIHostingController(rootView: LeaveDemoBar(bottomInset: bottom, onLeave: onLeave))
        hc.safeAreaRegions = []
        hc.view.backgroundColor = .clear
        hc.view.translatesAutoresizingMaskIntoConstraints = false

        let box = DemoBarContainerView()
        box.translatesAutoresizingMaskIntoConstraints = false
        box.backgroundColor = .clear
        box.addSubview(hc.view)
        window.addSubview(box)

        let h = box.heightAnchor.constraint(equalToConstant: Self.barHeight + bottom)
        NSLayoutConstraint.activate([
            box.leadingAnchor.constraint(equalTo: window.leadingAnchor),
            box.trailingAnchor.constraint(equalTo: window.trailingAnchor),
            box.bottomAnchor.constraint(equalTo: window.bottomAnchor),
            h,
            hc.view.leadingAnchor.constraint(equalTo: box.leadingAnchor),
            hc.view.trailingAnchor.constraint(equalTo: box.trailingAnchor),
            hc.view.topAnchor.constraint(equalTo: box.topAnchor),
            hc.view.bottomAnchor.constraint(equalTo: box.bottomAnchor),
        ])
        box.onWindowSafeAreaChange = { [weak self] inset in
            guard let self else { return }
            self.heightConstraint?.constant = Self.barHeight + inset
            self.host?.rootView = LeaveDemoBar(bottomInset: inset, onLeave: self.onLeave)
        }
        container = box
        host = hc
        heightConstraint = h
        return true
    }

    private func mainWindow() -> UIWindow? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let windows = scenes.flatMap(\.windows).filter { !$0.isHidden && $0.rootViewController != nil }
        return windows.first(where: \.isKeyWindow) ?? windows.first
    }

    private func detachViews() {
        container?.onWindowSafeAreaChange = nil
        container?.removeFromSuperview()
        container = nil
        host = nil
        heightConstraint = nil
    }

    private func teardown() {
        detachViews()
        insetRoot?.additionalSafeAreaInsets.bottom = 0
        insetRoot = nil
    }
}

private final class DemoBarContainerView: UIView {
    var onWindowSafeAreaChange: ((CGFloat) -> Void)?

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if let w = window { onWindowSafeAreaChange?(w.safeAreaInsets.bottom) }
    }

    override func safeAreaInsetsDidChange() {
        super.safeAreaInsetsDidChange()
        if let w = window { onWindowSafeAreaChange?(w.safeAreaInsets.bottom) }
    }
}

/// Persistent bottom strip while "Try the demo" is active, so the person can leave the demo from any screen in one tap.
struct LeaveDemoBar: View {
    @ObservedObject private var l10n = L10n.shared
    var bottomInset: CGFloat = 0
    /// In the tab bar's accessory slot (iOS 26.1+): the system draws the glass capsule, so no strip of its own.
    var inAccessory = false
    let onLeave: () -> Void

    /// Whether the strip shows: in the demo, except the store listing screenshots (`-demoInApp 1` in
    /// scripts/ios-shots.sh show the clean app unless `-showDemoBar 1`).
    static func wanted(inDemo: Bool) -> Bool {
        guard inDemo else { return false }
        #if DEBUG
        if UserDefaults.standard.bool(forKey: "demoInApp") && !UserDefaults.standard.bool(forKey: "showDemoBar") { return false }
        #endif
        return true
    }

    /// iOS 26.1 and later put the strip into the tab bar's accessory slot (`DemoTabAccessory`): the floating glass tab bar
    /// of iOS 26 ignores the window overlay's safe-area inset, so the overlay covered the bottom of the tab bar.
    static var inTabAccessory: Bool {
        if #available(iOS 26.1, *) { return true }
        return false
    }

    var body: some View {
        let _ = l10n.lang
        if inAccessory {
            row(onDark: false)
        } else {
            strip
        }
    }

    private func row(onDark: Bool) -> some View {
        HStack(spacing: 10) {
            Image("brand-dreamshift")
                .resizable()
                .scaledToFit()
                .frame(width: 18, height: 18)
                .clipShape(RoundedRectangle(cornerRadius: 4.5, style: .continuous))
                .accessibilityHidden(true)
            Text(tr("Demo"))
                .font(.footnote.weight(.semibold))
                .foregroundStyle(onDark ? Color.white : Color.primary)
            Spacer(minLength: 8)
            Button(action: onLeave) {
                Text(tr("Leave the demo"))
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(onDark ? Palette.pillBg : Palette.surface)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    // Fixed colors, not `.primary`: in the tab bar's glass accessory a hierarchical style is drawn with
                    // vibrancy, so the capsule came out a pale grey that looked disabled.
                    .background(onDark ? Color.white : Palette.ink, in: Capsule())
            }
            .buttonStyle(PressableStyle())
        }
        .padding(.horizontal, 16)
    }

    private var strip: some View {
        VStack(spacing: 0) {
            row(onDark: true)
                .frame(height: DemoBarOverlay.barHeight)
            if bottomInset > 0 {
                Color.clear.frame(height: bottomInset)
            }
        }
        .background(Palette.pillBg)
        .overlay(alignment: .top) {
            Rectangle().fill(Color.white.opacity(0.14)).frame(height: 0.5)
        }
    }
}

/// The root's one link action (made once, not on every redraw).
@MainActor
enum RootLinks {
    static let open = OpenURLAction { LinkOpening.handle($0) }
}

/// The setup wizard's "Scan the QR code" (J1, SetupWizardView): pair with Dreamshift (a computer or a shared server). Every Dreamshift code works:
/// a server's setup code or a computer's join code (Store.join asks for the phone's token), a phone code; an old
/// taskdesk://pair?… link says how to get a phone code (`Pairing.oldCodeText`), and so does the screen itself when
/// an older build's pairing no longer loads (`Pairing.hasOld`). This screen scans the code with the camera right away. Pasting the code is the fallback below
/// (opened by itself when the camera is off or denied). Pushed in SetupWizardView's NavigationStack, or shown as a sheet
/// in its own NavigationStack from Add server (`onClose`).
struct PairView: View {
    @EnvironmentObject var store: Store
    /// Opened from Settings › Environments › Connection › Your servers › Add server or the switcher in the task list (a sheet): Cancel closes it, and a
    /// new server closes it once it is added and current. nil: the first start (no server yet).
    var onClose: (() -> Void)? = nil
    @Environment(\.scenePhase) private var phase
    @State private var camera = CameraAccess.current
    @State private var manual = false
    @State private var notPairing = false
    @State private var badLink = false
    /// The scanned or pasted code is an old pairing link (or the saved pairing is one): `Pairing.oldCodeText` shows.
    @State private var oldCode = Pairing.hasOld
    /// A computer's invite link is joining (Store.join): scanning waits.
    @State private var joining = false
    /// The join with a computer's code failed.
    @State private var joinError: String?

    var body: some View {
        Form {
            Section {
                // LocalizedStringKey keeps the **bold** of the key cap.
                Text(LocalizedStringKey(tr("Scan any Dreamshift code: your server's setup code, a computer code or a phone code from Settings › Environments › Add.")))
                    .font(.callout)
                scanner
                    .listRowInsets(EdgeInsets())
                if oldCode {
                    Text(Pairing.oldCodeText).font(.footnote).foregroundStyle(Palette.danger)
                }
                if let joinError {
                    Text(tr("Cannot connect: {error}", ["error": joinError])).font(.footnote).foregroundStyle(Palette.danger)
                }
            }
            Section {
                DisclosureGroup(tr("Paste the code instead"), isExpanded: $manual) {
                    Button(tr("Paste the link")) { pasteLink() }
                    if badLink {
                        Text(tr("The clipboard holds no Dreamshift code."))
                            .font(.footnote).foregroundStyle(Palette.danger)
                    }
                }
            }
        }
        .navigationTitle(onClose == nil ? tr("Connect to Dreamshift") : tr("Add server"))
        .navigationBarTitleDisplayMode(onClose == nil ? .automatic : .inline)
        .toolbar {
            if let onClose {
                ToolbarItem(placement: .cancellationAction) { Button(tr("Cancel")) { onClose() } }
            }
        }
        .task {
            camera = await CameraAccess.request()
            if camera != .granted { manual = true }
        }
        // Back from Settings with the camera allowed: scan at once.
        .onChange(of: phase) { _, p in if p == .active { camera = CameraAccess.current } }
    }

    /// Once a code is read and the phone joins, the camera gives way to a loading view of the same size (the camera
    /// kept showing the code, as if nothing happened).
    @ViewBuilder private var scanner: some View {
        if joining {
            JoiningView()
        } else {
            cameraView
        }
    }

    @ViewBuilder private var cameraView: some View {
        switch camera {
        case .granted:
            QRScanner { code in scanned(code) }
                .aspectRatio(1, contentMode: .fit)
                .overlay(alignment: .bottom) {
                    if notPairing {
                        Text(tr("Not a Dreamshift connection code"))
                            .font(.footnote.weight(.semibold))
                            .padding(.horizontal, 12).padding(.vertical, 6)
                            .background(.regularMaterial, in: Capsule())
                            .padding(12)
                    }
                }
                .accessibilityLabel(tr("Camera, scanning for the connection QR code"))
        case .unknown:
            Color.black.aspectRatio(1, contentMode: .fit)
        case .denied:
            VStack(alignment: .leading, spacing: 8) {
                Text(tr("Dreamshift may not use the camera, so it cannot scan the code. Allow it in Settings, or paste the code below."))
                    .font(.callout).foregroundStyle(Palette.inkMuted)
                Button(tr("Open Settings")) {
                    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                }
            }
            .padding()
        case .unavailable:
            Text(tr("This {device} has no camera to scan with. Paste the code below.", ["device": Device.name]))
                .font(.callout).foregroundStyle(Palette.inkMuted)
                .padding()
        }
    }

    /// A code in the picture: a pairing link pairs at once (scanning it here is the person's own choice, unlike a link
    /// opened from elsewhere, which asks first in `DreamshiftApp`); anything else shows a short note and scanning goes on.
    private func scanned(_ code: String) {
        guard !joining else { return }
        let url = URL(string: code.trimmingCharacters(in: .whitespacesAndNewlines))
        if let url, Pairing.isOldCode(url) { oldCode = true; notPairing = false; return }
        guard let url, let p = Pairing.from(url: url) else {
            notPairing = true
            return
        }
        notPairing = false
        oldCode = false
        Haptics.success()
        connect(p)
    }

    private func pasteLink() {
        guard !joining else { return }
        let link = UIPasteboard.general.string.flatMap { URL(string: $0.trimmingCharacters(in: .whitespacesAndNewlines)) }
        if let link, Pairing.isOldCode(link) {
            badLink = false
            oldCode = true
        } else if let link, let p = Pairing.from(url: link) {
            badLink = false
            oldCode = false
            connect(p)
        } else {
            badLink = true
        }
    }

    /// A phone code pairs at once; a computer's join code joins first (Store.join), its error shows here. The server is
    /// added to the saved ones and made current; from Add server the sheet closes once it is.
    private func connect(_ p: Pairing) {
        joinError = nil
        guard p.needsToken else {
            store.pair(p)
            onClose?()
            return
        }
        joining = true
        Task {
            do { try await store.join(p); onClose?() } catch { joinError = error.localizedDescription }
            joining = false
        }
    }
}

/// Where the camera was while a scanned code joins: a spinner and what happens, in the camera's square.
struct JoiningView: View {
    var body: some View {
        VStack(spacing: 14) {
            EclipseMark(size: 64).padding(.bottom, 54)
            Text(tr("Connecting to Dreamshift")).font(.headline).foregroundStyle(Palette.ink).shimmer(duration: 3.2)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .aspectRatio(1, contentMode: .fit)
        .background(Palette.inkMuted.opacity(0.08))
        .accessibilityElement(children: .combine)
    }
}

/// An otpauth:// link the app was opened with (AddCodeSheet).
struct CodeLink: Identifiable { var url: String; var id: String { url } }

struct BadCodeLink: View {
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            ContentUnavailableView(tr("Not a code Dreamshift can keep"), systemImage: "exclamationmark.triangle", description: Text(tr("Only time-based one-time codes (TOTP) work. Ask the site for an authenticator-app code.")))
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("OK") { dismiss() } } }
        }
    }
}

/// The Dreamshift network after the app leaves the front: it keeps running `keep` seconds (a background task), so
/// coming back from a quick look at another app needs no new start (about 5 s on a good network). Then it ends.
@MainActor
enum WarmNetwork {
    static let keep: TimeInterval = 20
    private static var gen = 0
    private static var task: UIBackgroundTaskIdentifier = .invalid

    static func leave() {
        gen += 1
        let g = gen
        end()
        task = UIApplication.shared.beginBackgroundTask(withName: "Dreamshift network") {
            MainActor.assumeIsolated { MeshNet.stop(); end() }
        }
        Task {
            try? await Task.sleep(for: .seconds(keep))
            guard gen == g else { return }
            MeshNet.stop()
            end()
        }
    }

    /// The app is in front again: the node stays.
    static func back() {
        gen += 1
        end()
    }

    private static func end() {
        guard task != .invalid else { return }
        UIApplication.shared.endBackgroundTask(task)
        task = .invalid
    }
}

/// iOS's background refresh (BGAppRefreshTask): now and then, while the app is in the background, it loads the newest
/// list (Store.backgroundRefresh), so the app opens on a current list. iOS decides when (often every 15 min to hours).
enum BackgroundRefresh {
    static let id = "dev.taskdesk.refresh"

    /// In application(_:didFinishLaunchingWithOptions:), before the launch ends (iOS's rule).
    static func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: id, using: nil) { task in
            schedule()
            let work = Task { @MainActor in
                let ok = await (Store.live ?? Store()).backgroundRefresh()
                task.setTaskCompleted(success: ok)
            }
            task.expirationHandler = { work.cancel() }
        }
    }

    static func schedule() {
        let r = BGAppRefreshTaskRequest(identifier: id)
        r.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(r)
    }
}

/// iOS 26.1 and later: "Leave the demo" in the tab bar's accessory slot, right above the floating tab bar on every tab
/// (as Music's mini player). Older systems keep `DemoBarOverlay` at the bottom of the window.
/// Only in the demo is the slot there at all, not just switched off: outside it nothing of the slot is left in the tab
/// view (on the open iPhone Duo the tab bar sits in the side strip, so a slot would have nowhere to go but the bottom).
struct DemoTabAccessory: ViewModifier {
    let shown: Bool
    let onLeave: () -> Void

    func body(content: Content) -> some View {
        if #available(iOS 26.1, *), shown {
            content.tabViewBottomAccessory(isEnabled: true) { LeaveDemoBar(inAccessory: true, onLeave: onLeave) }
        } else {
            content
        }
    }
}
