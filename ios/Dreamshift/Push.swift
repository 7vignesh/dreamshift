import SwiftUI
import UIKit
import UserNotifications

/// Push notifications: when a task lands in Needs input (a question, a done card, an error, a reminder),
/// Dreamshift sends a notification over Apple's push service (server/push.ts). A tap opens the task.
@MainActor
final class Push: NSObject, ObservableObject {
    static let shared = Push()

    /// The task a tapped notification wants open (TaskListView opens it and sets this back to nil).
    @Published var openTask: String?
    /// A tap on a "login needs you" notification: open Logins.
    @Published var openLogins = false
    /// A tap on a protected-account request: open Protected accounts.
    @Published var openVault = false
    /// The request whose approval starts at once (Face ID) when Protected opens: the "Approve with Face ID" button of
    /// a task's approval card (ApprovalsCard). Taken (set back to nil) by the row that starts it.
    @Published var approveNow: String?
    /// A tap on a Mac guard request: open Settings › Your Mac.
    @Published var openMac = false
    /// A tap on a to-do reminder: open the To-dos list.
    @Published var openTodos = false
    /// A priority task's card came in while the app is open (`priority: true` in the push): the list loads again at
    /// once and shows its in-app heads-up instead of the system banner (TaskListView, PriorityHeadsUp).
    @Published var priorityCard: String?
    @Published private(set) var permission: UNAuthorizationStatus = .notDetermined
    /// nil until the server answered; false: neither an Apple push key (TASKDESK_APNS_*) nor the push relay reaches this phone.
    @Published private(set) var serverReady: Bool?
    @Published private(set) var problem: String?
    /// This build was signed without the push entitlement (a free Apple team, or `TASKDESK_PUSH=off` in
    /// scripts/mobile-install.sh): no notifications, everything else works. Open the app to see what needs you.
    @Published private(set) var buildHasNoPush = false
    private var token: String?
    /// What each saved server was last told (server id → token and switches): an unchanged one is not sent again.
    private var sentFor: [String: String] = [:]
    /// This iPhone's own switch (Settings › Notifications): off, Dreamshift sends it nothing (server/push.ts `muted`).
    @Published private(set) var enabled: Bool = UserDefaults.standard.object(forKey: Push.enabledKey) as? Bool ?? true
    private static let enabledKey = "pushEnabled"

    /// The kinds of notifications, as server/push.ts `NOTIFY_KINDS` names them. Each can be turned off on its own.
    struct Kind: Identifiable { let id: String; let title: String; let detail: String }
    static var kinds: [Kind] { [
        Kind(id: "question", title: tr("Questions"), detail: tr("A chat asks you something or waits for your reply")),
        Kind(id: "approval", title: tr("Approvals"), detail: tr("{biometry} requests: protected accounts, your computer, logins, cards, SMS codes, passkeys", ["biometry": Biometry.name])),
        Kind(id: "done", title: tr("Done"), detail: tr("A chat finished and shows its result")),
        Kind(id: "problem", title: tr("Errors and limits"), detail: tr("A chat stopped with an error or hit a usage limit")),
        Kind(id: "reminder", title: tr("Back from Later"), detail: tr("A chat in Later comes back")),
        Kind(id: "todo", title: tr("To-do reminders"), detail: tr("A reminder you set on a to-do")),
        Kind(id: "account", title: tr("Logins and handovers"), detail: tr("A login or connector broke, a Bot is handed over to you")),
    ] }
    /// The kinds this iPhone does not want (server/push.ts `off`). Empty: every kind comes.
    @Published private(set) var off: Set<String> = Set(UserDefaults.standard.stringArray(forKey: Push.offKey) ?? [])
    private static let offKey = "pushOff"

    /// Each time the app opens: ask once, then register (the device token can change).
    func start() {
        let center = UNUserNotificationCenter.current()
        center.setNotificationCategories(Self.categories)
        // Simulator walkthroughs, CI screenshots (-demoPair) and unit tests (the app hosts them): no permission alert,
        // which would stay over every later launch on that simulator.
        if UserDefaults.standard.string(forKey: "demoPair") != nil || ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil {
            Task { await refreshPermission() }; return
        }
        center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            Task { @MainActor in
                await self.refreshPermission()
                if granted { UIApplication.shared.registerForRemoteNotifications() }
            }
        }
    }

    func refreshPermission() async {
        permission = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }

    func didRegister(_ data: Data) {
        token = data.map { String(format: "%02x", $0) }.joined()
        problem = nil
        Task { await send() }
    }

    func didFail(_ error: Error) {
        // iOS says so with "no valid 'aps-environment' entitlement" (NSCocoaErrorDomain 3000).
        let e = error as NSError
        if (e.domain == NSCocoaErrorDomain && e.code == 3000) || e.localizedDescription.contains("aps-environment") {
            buildHasNoPush = true
            problem = nil
        } else {
            problem = error.localizedDescription
        }
    }

    /// Tells the saved servers this device's token (docs/multi-server-push.md): notifications come from all of them,
    /// each with its `sid`. A server on the Dreamshift network is told only while the app is on it (its node runs for
    /// the current server only); it stays registered after a switch.
    func send(force: Bool = false) async {
        guard token != nil else { return }
        let current = Servers.currentId
        await withTaskGroup(of: Void.self) { g in
            for s in Servers.all {
                guard s.id == current, let p = Pairing.load(id: s.id), !p.isDemo else { continue }
                g.addTask { await self.send(to: p, current: s.id == current, force: force) }
            }
        }
    }

    /// Registers again with one server, now (a network server the app leaves while its node still runs: it learns
    /// `badgeSum` before the app stops reaching it).
    func resend(to pairing: Pairing) async {
        guard token != nil, !pairing.isDemo else { return }
        await send(to: pairing, current: pairing.id == Servers.currentId, force: false)
    }

    /// One server's registration. `current`: its answer says whether notifications can reach this phone (`serverReady`).
    private func send(to pairing: Pairing, current: Bool, force: Bool) async {
        guard let token else { return }
        let sid = pairing.id
        // Several saved servers: each sends its count in the payload, not as aps.badge, and the phone shows the sum
        // (PushBadges). Told again when the number of servers crosses 1 and 2 (part of `key`).
        let badgeSum = Servers.all.count > 1
        let key = "\(pairing.host):\(pairing.port):\(token):\(enabled):\(off.sorted().joined(separator: ",")):\(badgeSum)"
        if sentFor[sid] == key && !force { return }
        var body: [String: Any] = ["token": token, "env": Self.environment, "name": UIDevice.current.name, "muted": !enabled, "off": off.sorted(), "sid": sid, "badgeSum": badgeSum]
        // The bundle and this server's own sealing key: a server without Apple's key for this bundle sends through the
        // Dreamshift push relay, end to end encrypted (PushSeal.swift, server/pushrelay.ts).
        if let bundle = Bundle.main.bundleIdentifier { body["bundle"] = bundle }
        // The extension finds each server's own key through the saved servers' list: write it for an install from before that list.
        if PushBadges.knownIds() == nil { PushBadges.setKnown(Servers.all.map(\.id)) }
        let sealKey = PushSeal.keyForServer(sid: sid)
        if let sealKey { body["key"] = sealKey }
        let api = API(pairing: pairing)
        guard (try? await api.ready()) != nil, let r = api.request("/api/push", method: "POST", body: body) else { return }
        do {
            let (data, resp) = try await URLSession.shared.data(for: api.fresh(r))
            guard (resp as? HTTPURLResponse)?.statusCode == 200 else { return }
            sentFor[sid] = key
            if sealKey != nil { PushSeal.told(sid) }
            if current { serverReady = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["configured"] as? Bool }
        } catch {
            // offline: the next start tries again
        }
    }

    /// The switch: off tells the server to send this iPhone nothing; on registers again (and asks iOS first when it
    /// never did). Kept when the server is not reachable now: the next start sends it.
    func setEnabled(_ on: Bool) async {
        enabled = on
        UserDefaults.standard.set(on, forKey: Self.enabledKey)
        if on && permission == .notDetermined { start() }
        await send(force: true)
    }

    /// One kind on or off (Settings › Notifications). Kept when the server is not reachable now: the next start sends it.
    func setKind(_ id: String, on: Bool) async {
        if on { off.remove(id) } else { off.insert(id) }
        UserDefaults.standard.set(off.sorted(), forKey: Self.offKey)
        await send(force: true)
    }

    /// This server was removed from the saved ones: it stops sending to this device, and its sealing key goes (each
    /// server has its own; `forgetKey` when the last server goes).
    /// The returned task ends when the server was told (or could not be): the Dreamshift network's node stays up until then.
    @discardableResult
    func unregister(_ pairing: Pairing) -> Task<Void, Never>? {
        let api = API(pairing: pairing)
        sentFor[pairing.id] = nil
        PushSeal.forget(sid: pairing.id)
        if pairing.id == Servers.currentId || Servers.currentId == nil { serverReady = nil }
        // A server on the Dreamshift network is reached only through its own node: when another server's node runs, the
        // request (with this server's token) would go to that one. Then it is not told; its pushes name a server that is
        // no longer saved, and the phone drops them (`known`).
        if let m = pairing.mesh, !MeshNet.isRunning(for: m) { return nil }
        guard let token, let r = api.request("/api/push/remove", method: "POST", body: ["token": token, "sid": pairing.id]) else { return nil }
        return Task { _ = try? await URLSession.shared.data(for: api.fresh(r)) }
    }

    /// The last saved server was removed: the sealing key goes too (a server paired later gets a new one).
    func forgetKey() { PushSeal.forget(); PushBadges.clear() }

    /// Before unpairing the last server: it stops sending, and the sealing key goes.
    @discardableResult
    func forget(_ pairing: Pairing) -> Task<Void, Never>? {
        defer { forgetKey() }
        return unregister(pairing)
    }

    /// The app came to the front: every request that waits for a decision pops up at once (ApprovalPrompt.swift), also
    /// when its notification was missed or swiped away. Paired, but the Mac's logins key is not added yet: Your Mac
    /// asks for Face ID once (MacView.swift addMacLogins).
    func checkVault() async {
        await ApprovalCenter.shared.refresh(force: true)
        // The answer that read just got (one request, not a second one here).
        guard ApprovalCenter.shared.shown.isEmpty, let data = ApprovalCenter.shared.vault,
              let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        let logins = o["logins"] as? [String: Any]
        // A pending security switch is handled by the approval poll, including while the app stays open.
        if !(logins?["relink"] is [String: Any]), logins?["macToAdd"] is [String: Any],
           MacGuardKey.pairedLoginsKey != nil { openMac = true }
    }

    /// A test notification to this person's phones. Returns what to show.
    func test() async -> String {
        await send(force: true)
        guard let pairing = Pairing.load() else { return tr("Not connected.") }
        let api = API(pairing: pairing)
        try? await api.ready()
        guard let r = api.request("/api/push/test", method: "POST", body: [:]) else { return tr("Not connected.") }
        guard let reply = try? await URLSession.shared.data(for: r),
              let o = try? JSONSerialization.jsonObject(with: reply.0) as? [String: Any] else { return tr("Dreamshift is not reachable.") }
        if o["configured"] as? Bool == false { return tr("Dreamshift cannot reach this phone: no Apple push key and no push relay. On the server: sudo ./scripts/push-key.sh, or leave TASKDESK_PUSH_RELAY on.") }
        let sent = o["sent"] as? Int ?? 0
        return sent > 0 ? tr("Sent. It arrives in a few seconds.") : tr("Not sent: no device registered or Apple refused it. See the Dreamshift log.")
    }

    // MARK: Buttons on a notification (long press): answer without opening the app

    static let answerAction = "td.answer", replyAction = "td.reply", remindAction = "td.remind", archiveAction = "td.archive"

    /// The same category names as categoryOf() in server/push.ts. Made at each start, in the app's language.
    static var categories: Set<UNNotificationCategory> {
        let answer = UNNotificationAction(identifier: answerAction, title: tr("Send the recommended answer"), options: [], icon: UNNotificationActionIcon(systemImageName: "checkmark"))
        let reply = UNTextInputNotificationAction(identifier: replyAction, title: tr("Reply"), options: [], icon: UNNotificationActionIcon(systemImageName: "arrowshape.turn.up.left"), textInputButtonTitle: tr("Send"), textInputPlaceholder: tr("Your answer"))
        let remind = UNNotificationAction(identifier: remindAction, title: tr("Remind in 1 hour"), options: [], icon: UNNotificationActionIcon(systemImageName: "clock"))
        let archive = UNNotificationAction(identifier: archiveAction, title: tr("Archive##verb"), options: [.destructive], icon: UNNotificationActionIcon(systemImageName: "archivebox"))
        return [
            UNNotificationCategory(identifier: "td-ask-option", actions: [answer, reply, remind], intentIdentifiers: []),
            UNNotificationCategory(identifier: "td-done", actions: [reply, remind, archive], intentIdentifiers: []),
            UNNotificationCategory(identifier: "td-task", actions: [reply, remind], intentIdentifiers: []),
            // clipboard_set (server/clipboard.ts): Copy opens the app, which puts the agent's text into the clipboard.
            UNNotificationCategory(identifier: "td-clipboard", actions: [UNNotificationAction(identifier: AgentClipboard.copyAction, title: tr("Copy"), options: [.foreground], icon: UNNotificationActionIcon(systemImageName: "doc.on.doc"))], intentIdentifiers: []),
        ]
    }

    /// What a failed button says: the server's own reason when it answered.
    nonisolated static func failureText(_ error: Error) -> String {
        if case APIError.http = error { return error.localizedDescription }
        return tr("Dreamshift was not reachable. Open the chat to answer.")
    }

    /// Runs a notification button against the paired Dreamshift (the app may only be woken in the background for it).
    /// The button goes to the server the notification came from (`sid`), with that server's saved token, also when the
    /// app is on another one. A server on the Dreamshift network that is not the current one while the app is in front:
    /// its node cannot run next to the current one's, so the app switches to it and opens the task instead.
    nonisolated static func perform(_ action: String, info: [AnyHashable: Any], text: String?) async {
        guard let id = info["taskId"] as? String else { return }
        let sid = info["sid"] as? String
        let current = Servers.currentId
        // A push that names a server goes only there; one of a server no longer saved does nothing.
        let named = sid.map { !$0.isEmpty } ?? false
        guard let pairing = named ? Pairing.load(id: sid!) : Pairing.load() else { return }
        if pairing.mesh != nil, pairing.id != current, MeshNet.isInFront {
            await open(task: id, sid: pairing.id)
            return
        }
        var api = API(pairing: pairing)
        api.direct = true
        let askId = info["askId"] as? String
        do {
            switch action {
            case answerAction:
                guard let answer = info["answer"] as? String else { return }
                try await api.reply(id, text: answer, askId: askId)
            case replyAction:
                let t = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !t.isEmpty else { return }
                try await api.reply(id, text: t, askId: askId)
            case remindAction:
                try await api.action(id, "remind", body: ["until": remindIn(hours: 1)])
            case archiveAction:
                try await api.action(id, "archive")
            default:
                return
            }
            await clear([id], sid: sid)
            await stopNetInBackground()
        } catch {
            await stopNetInBackground()
            // Not sent: say so, so the answer is not silently lost (a tap opens the task).
            let c = UNMutableNotificationContent()
            c.title = tr("Not sent")
            c.body = failureText(error)
            c.userInfo = sid.map { ["taskId": id, "sid": $0] } ?? ["taskId": id]
            c.threadIdentifier = PushBadges.thread(sid: sid, taskId: id)
            try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "failed-\(PushBadges.thread(sid: sid, taskId: id))", content: c, trigger: nil))
        }
    }

    /// Opens a task of a saved server: the app switches to that server first when it is on another one, and then the task
    /// opens (a moment later, so the list's switch does not close it again).
    static func open(task id: String, sid: String?) async {
        if await switchTo(sid) { try? await Task.sleep(for: .milliseconds(300)) }
        await MainActor.run { Push.shared.openTask = id }
    }

    /// Makes `sid` the current server when it is a saved one and not current yet. true: it switched.
    @discardableResult
    nonisolated static func switchTo(_ sid: String?) async -> Bool {
        guard let sid, !sid.isEmpty, sid != Servers.currentId, Servers.all.contains(where: { $0.id == sid }) else { return false }
        await MainActor.run {
            if let store = Store.live { store.switchServer(sid) } else { Servers.setCurrent(sid) }
        }
        return true
    }

    /// A button run while the app stays in the background started the Dreamshift network's node: end it again.
    nonisolated static func stopNetInBackground() async {
        await MainActor.run { if UIApplication.shared.applicationState == .background { MeshNet.stop() } }
    }

    // MARK: Take back notifications of tasks that no longer wait

    /// Removes the notifications of these tasks from the list (answered elsewhere, archived, reminded). `sid`: only
    /// those of that server (another server's task may have the same id); nil: every server's.
    nonisolated static func clear(_ taskIds: [String], sid: String? = nil) async {
        let center = UNUserNotificationCenter.current()
        let ids = Set(taskIds)
        let stale = await center.deliveredNotifications().filter { n in
            let info = n.request.content.userInfo
            guard let id = info["taskId"] as? String, ids.contains(id) else { return false }
            return PushBadges.same(info, sid: sid)
        }
        if !stale.isEmpty { center.removeDeliveredNotifications(withIdentifiers: stale.map(\.request.identifier)) }
    }

    /// A removed server's notifications go (all of them; older ones without `sid` stay).
    nonisolated static func clearAll(sid: String) async {
        let center = UNUserNotificationCenter.current()
        let stale = await center.deliveredNotifications().filter { ($0.request.content.userInfo["sid"] as? String) == sid }
        if !stale.isEmpty { center.removeDeliveredNotifications(withIdentifiers: stale.map(\.request.identifier)) }
    }

    /// After each list refresh of the current server (`sid`): every notification of its tasks that no longer wait goes.
    /// Other servers' notifications stay (their list is not loaded here).
    nonisolated static func prune(waiting: Set<String>, sid: String?) async {
        let center = UNUserNotificationCenter.current()
        // Only older ones: a list fetched just before the task came back could else take a brand-new notification.
        let before = Date().addingTimeInterval(-20)
        let stale = await center.deliveredNotifications().filter { n in
            let info = n.request.content.userInfo
            guard let id = info["taskId"] as? String, n.date < before, PushBadges.same(info, sid: sid) else { return false }
            return !waiting.contains(id)
        }
        if !stale.isEmpty { center.removeDeliveredNotifications(withIdentifiers: stale.map(\.request.identifier)) }
    }

    /// The push environment of this build: development for builds from Xcode, production for TestFlight and the App Store.
    static let environment: String = {
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let raw = try? Data(contentsOf: url), let text = String(data: raw, encoding: .isoLatin1),
              let range = text.range(of: #"<key>aps-environment</key>\s*<string>([a-z]+)</string>"#, options: .regularExpression)
        else { return "production" } // no profile inside: an App Store build
        return text[range].contains("production") ? "production" : "development"
    }()
}

extension Push: UNUserNotificationCenterDelegate {
    /// The app is open: still show it, unless that task is on screen anyway.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        let info = PushSeal.opened(notification.request.content.userInfo)
        // A server no longer saved: nothing shows.
        if !PushBadges.known(info["sid"] as? String) { return [] }
        if ComputerPush(info) == .relink, await ApprovalCenter.shared.refreshRelink(sid: info["sid"] as? String) {
            return [.list]
        }
        // Regular approvals have their own popup.
        if ComputerPush.usesApprovalPopup(info) {
            await ApprovalCenter.shared.refresh(force: true)
            return [.list]
        }
        // A priority task's card: the app's own heads-up shows it (not while that task is open), with a sound.
        if info["priority"] as? Bool == true, let id = info["taskId"] as? String {
            await MainActor.run { Push.shared.priorityCard = id }
            return [.list, .sound]
        }
        return [.banner, .list, .sound]
    }

    /// The completion-handler form on purpose, not `async`: iOS calls the completion of the `async` form on the thread
    /// where it returns, which for a nonisolated method is a background thread, and UIKit's snapshot update after a tap
    /// then asserts there and the app crashes (TestFlight crash in `userNotificationCenter(_:didReceive:)`). The work
    /// runs as before; the completion goes back to the main thread.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = PushSeal.opened(response.notification.request.content.userInfo)
        let action = response.actionIdentifier
        let text = (response as? UNTextInputNotificationResponse)?.userText
        Task {
            await Push.handleTap(action: action, info: info, text: text)
            await MainActor.run { completionHandler() }
        }
    }

    /// The server id a clipboard push should fetch from (`nil` when a named server is no longer saved).
    nonisolated static func clipboardServer(info: [AnyHashable: Any], saved: [String], current: String?) -> String? {
        if let sid = info["sid"] as? String, !sid.isEmpty {
            return saved.contains(sid) ? sid : nil
        }
        return current
    }

    /// What a tap on a notification (or one of its buttons) does.
    private nonisolated static func handleTap(action: String, info: [AnyHashable: Any], text: String?) async {
        // An agent's text for the clipboard (server/clipboard.ts): Copy, or a tap on the notification, copies it.
        if info["open"] as? String == "clipboard", action != UNNotificationDismissActionIdentifier {
            Servers.migrate()
            if let id = info["clip"] as? String,
               let target = clipboardServer(info: info, saved: Servers.all.map(\.id), current: Servers.currentId),
               let pairing = Pairing.load(id: target) {
                if await switchTo(target) { try? await Task.sleep(for: .milliseconds(300)) }
                var api = API(pairing: pairing)
                api.direct = true
                await AgentClipboard.take(id: id, api)
            }
            return
        }
        if action != UNNotificationDefaultActionIdentifier && action != UNNotificationDismissActionIdentifier {
            await Push.perform(action, info: info, text: text)
            return
        }
        // Dismissing a linking banner must not switch servers or start a pairing.
        if action == UNNotificationDismissActionIdentifier, ComputerPush(info) != nil { return }
        // A notification of another saved server: the app goes to that server first (its tasks, its approvals).
        let sid = info["sid"] as? String
        if let id = info["taskId"] as? String, info["open"] == nil {
            await open(task: id, sid: sid)
            return
        }
        if await switchTo(sid) { try? await Task.sleep(for: .milliseconds(300)) }
        // A tap opens the page. Only the button there starts a new pairing.
        if ComputerPush(info) != nil {
            await MainActor.run { Push.shared.openMac = true }
            return
        }
        if ComputerPush.usesApprovalPopup(info) {
            await Push.shared.checkVault()
            return
        }
        if info["open"] as? String == "todos" {
            await MainActor.run { Push.shared.openTodos = true }
            return
        }
        if info["open"] as? String == "logins" {
            await MainActor.run { Push.shared.openLogins = true }
            return
        }
        guard let id = info["taskId"] as? String else { return }
        await MainActor.run { Push.shared.openTask = id }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = Push.shared
        BackgroundRefresh.register()
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in Push.shared.didRegister(deviceToken) }
    }

    /// A push that wakes the app (server push.ts): a silent one (retractTask: a task no longer waits, so its
    /// notification goes and the badge is set) or a notification with content-available. Either way the app loads
    /// the newest list in the background (Store.backgroundRefresh), so it opens on a current list.
    func application(_ application: UIApplication, didReceiveRemoteNotification sealedInfo: [AnyHashable: Any]) async -> UIBackgroundFetchResult {
        let userInfo = PushSeal.opened(sealedInfo) // through the push relay: sealed (PushSeal.swift)
        // `sid` and `badge`: top-level on a direct push, inside the sealed blob through the relay (opened above).
        let sid = userInfo["sid"] as? String
        // A server no longer saved (removed while it could not be told): its pushes are dropped.
        guard PushBadges.known(sid) else { return .noData }
        if let id = userInfo["mintForget"] as? String {
            await MintHolder.shared.forget(id)
            return .newData
        }
        if let id = userInfo["mintRemint"] as? String {
            let named = sid.map { !$0.isEmpty } ?? false
            if let pairing = named ? Pairing.load(id: sid!) : Pairing.load() {
                var api = API(pairing: pairing)
                api.direct = true
                await MintHolder.shared.remint(id: id, api: api)
                await Push.stopNetInBackground()
            }
            return .newData
        }
        if let ids = userInfo["clear"] as? [String] { await Push.clear(ids, sid: sid) }
        // Each server sends its own count (with several servers in the payload, also as a silent push of its own): the
        // badge is the sum over every saved server.
        if let badge = (userInfo["badge"] as? Int) ?? ((userInfo["aps"] as? [String: Any])?["badge"] as? Int) {
            let shown = sid.map { $0.isEmpty ? badge : PushBadges.set($0, badge) } ?? badge
            try? await UNUserNotificationCenter.current().setBadgeCount(shown)
        }
        let loaded = await Task { @MainActor in await (Store.live ?? Store()).backgroundRefresh() }.value
        return loaded ? .newData : (userInfo["clear"] != nil ? .newData : .noData)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { @MainActor in Push.shared.didFail(error) }
    }

    /// A wide window (the open iPhone Duo, an iPad) turns every way; a narrow one stays upright except in the media viewer
    /// (Orientation in MediaViewer.swift).
    func application(_ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?) -> UIInterfaceOrientationMask {
        MainActor.assumeIsolated { Orientation.mask(for: window) }
    }
}
