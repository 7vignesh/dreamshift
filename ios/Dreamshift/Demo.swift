import Foundation

/// The demo: "Try the demo" on the pairing screen. A phone listener inside the app with sample tasks, so the app can be
/// tried (and reviewed in the App Store and TestFlight) without a Dreamshift of one's own. Every request to `Demo.host`
/// is answered here by `DemoURLProtocol`; nothing leaves the phone. A reply or a picked next step sets the task to work
/// and, a few seconds later, it comes back with a done card, like an agent would. The sample tasks, chats, to-dos and
/// issues are web/demo.json (a resource of the app), the same file the web, the desktop app and Android's Demo.kt read;
/// its `_about` says how the relative times work.
enum Demo {
    /// A colour as the server takes it.
    private static func isColor(_ c: String) -> Bool { c.range(of: "^#[0-9a-fA-F]{6}$", options: .regularExpression) != nil }
    static let host = "demo.taskdesk.invalid"
    static let pairing = Pairing(host: host, port: 5272, token: "demo")
    private typealias Obj = [String: Any]
    /// web/demo.json, read once. nil when it is missing or broken: the demo then starts empty (no tasks) instead of crashing.
    private static let sample: Obj? = {
        guard let url = Bundle.main.url(forResource: "demo", withExtension: "json") else {
            NSLog("Demo: demo.json is not in the app bundle; the demo starts empty") // i18n-ignore: a log line
            return nil
        }
        guard let data = try? Data(contentsOf: url), let o = (try? JSONSerialization.jsonObject(with: data)) as? Obj else {
            NSLog("Demo: demo.json does not read; the demo starts empty") // i18n-ignore: a log line
            return nil
        }
        return o
    }()
    private static let dir = sample?["dir"] as? String ?? "/home/alice/Source/"
    private static let workMs = num(sample?["workMs"]) ?? 6_000
    /// demo.json in the person's language (`localize`), made each time the demo opens.
    nonisolated(unsafe) private static var words: Obj = [:]
    /// The card every piece of demo work comes back with (`done`), and the Now lines of a working task.
    private static var doneCard: Obj { words["done"] as? Obj ?? [:] }
    private static var workingNow: String { words["workingNow"] as? String ?? "" }
    private static var newTaskNow: String { words["newTaskNow"] as? String ?? "" }

    /// demo.json in the person's language, by its own rule (`i18n`; the same as `localize` in web/demo.ts and Demo.kt):
    /// the strings under its `text` keys, in its `lists` arrays, the `name` of each item under its `named` keys and the
    /// `text` keys inside the JSON strings under its `json` keys go through tr(); ids, times, commands and a tool's JSON
    /// answer stay.
    static func localize(_ d: [String: Any], say: (String) -> String = { tr($0) }) -> [String: Any] {
        let rule = d["i18n"] as? [String: Any] ?? [:]
        func keys(_ k: String) -> Set<String> { Set(rule[k] as? [String] ?? []) }
        let text = keys("text"), lists = keys("lists"), named = keys("named"), json = keys("json")
        func walk(_ v: Any, _ key: String) -> Any {
            if let s = v as? String {
                if text.contains(key) { return s.hasPrefix("{") ? s : say(s) }
                if json.contains(key), let o = (try? JSONSerialization.jsonObject(with: Data(s.utf8))) as? [String: Any],
                   let out = try? JSONSerialization.data(withJSONObject: walk(o, ""), options: [.withoutEscapingSlashes]),
                   let back = String(data: out, encoding: .utf8) { return back }
                return s
            }
            if let a = v as? [Any] {
                return a.map { x -> Any in
                    if lists.contains(key), let s = x as? String { return say(s) }
                    if named.contains(key), var o = walk(x, "") as? [String: Any], let n = (x as? [String: Any])?["name"] as? String {
                        o["name"] = say(n)
                        return o
                    }
                    return walk(x, "")
                }
            }
            if let o = v as? [String: Any] {
                var out: [String: Any] = [:]
                for (k, x) in o { out[k] = k == "_about" || k == "i18n" ? x : walk(x, k) }
                return out
            }
            return v
        }
        return walk(d, "") as? [String: Any] ?? d
    }
    /// The keys of demo.json that only say a time or a folder relative to now; they never reach an answer.
    static let relativeKeys: Set<String> = ["ago", "remindInDays", "pinnedAgo", "dueInDays", "dueTime", "doneAgo", "folder"]
    private static let lock = NSLock()
    nonisolated(unsafe) private static var state: State?

    private static func num(_ v: Any?) -> Double? { (v as? NSNumber)?.doubleValue }

    private final class State {
        var tasks: [Obj] = []
        var events: [String: [Obj]] = [:]
        var todos: [Obj] = []
        var issues: [Obj] = []
        var issueGroups: [Obj] = []
        var issueLabels: [Obj] = []
        var removedIssues: [String: Obj] = [:]
        var groups: [Obj] = []
        var me: Obj = ["person": "demo", "name": "Alice", "multiplayer": false, "workingChip": false, "voice": false, "chatSteps": "fold",
                       "caps": ["vault": true, "logins": false, "bots": false]]
        /// `-demoTeam 1` (simulator shots, SHOTS_ONLY=bots): a shared server with two more people and two Bots, one of
        /// them offered to Alice (the takeover card, Bot settings' Owner and People). Never in the demo people try.
        var people: [Obj] = [["id": "demo", "name": "Alice"]]
        var workUntil: [String: Double] = [:]
        /// `-demoIncoming <seconds>` with `-demoLong 1` (ChatHoldTests): the long chat gets new rows while it is open,
        /// one batch each time: when each comes in (first a tool step, then the agent's message, then a short one).
        var incoming: [Double] = []
        /// `-demoBusy <seconds>` with `-demoLong 1` (TypingPerfTests): the long chat's agent works that long, a tool row
        /// every 1.5 s, and writes the whole time (TypingProbe.busyText).
        var busyUntil = 0.0
        var busyRowAt = 0.0
        /// `-demoPatchOld <seconds>` with `-demoLong 1` (ChatListTests): grows early assistant rows above the viewport.
        var patchOldAt = 0.0
        var bugOffers = true
        /// Settings › Profile › Profile picture (the team flavour only: a shared server): an upload, with a GitHub picture
        /// to go back to (ProfilePictureRow).
        var profilePicture: Obj = ["mode": "upload"]
        var reports: [Obj] = []
        // Approvals (Settings › Passwords and keys and the popup): the card payment of "Renew the domain" asks once its chat
        // is opened (askToPay), the same demo moment as Android's Demo.kt.
        var grants: [Obj] = []
        var n = 100
        /// `-demoProjects 1` (simulator shots, SHOTS_ONLY=projects): the person sorts by projects (Projects.swift), two
        /// projects with a folder and instructions, and an archived chat only the project page lists. Off in the demo
        /// people try, so its list stays as it is.
        var projects: Obj?
        var projectArchive: [Obj] = []

        init(now: Double) {
            Demo.words = Demo.localize(Demo.sample ?? [:])
            let d = Demo.words
            let day0 = (now / 86_400_000).rounded(.down) * 86_400_000
            // `remindInDays`: 08:00 UTC that many days from today.
            func at9(_ d: Double) -> Double { day0 + d * 86_400_000 + 8 * 3_600_000 }
            func ago(_ o: Obj) -> Double { Demo.num(o["ago"]) ?? 0 }
            // `dueInDays` (+ `dueTime`): a local date that many days from today, "yyyy-MM-dd" or "yyyy-MM-ddTHH:MM".
            func due(_ o: Obj) -> String? {
                guard let days = Demo.num(o["dueInDays"]) else { return nil }
                let today = Date(timeIntervalSince1970: now / 1000)
                let day = Calendar.current.date(byAdding: .day, value: Int(days), to: today) ?? today
                return TodoRules.dayString(day) + ((o["dueTime"] as? String).map { "T" + $0 } ?? "")
            }
            func plain(_ o: Obj) -> Obj { o.filter { !Demo.relativeKeys.contains($0.key) } }
            func task(_ id: String, _ title: String, _ folder: String, _ ago: Double, _ extra: Obj = [:]) {
                var t: Obj = ["id": id, "title": title, "cwd": Demo.dir + folder, "status": "input", "busy": false, "updatedAt": now - ago]
                t.merge(extra) { _, b in b }
                tasks.append(t)
            }
            for raw in d["tasks"] as? [Obj] ?? [] {
                var t: Obj = ["status": "input", "busy": false]
                t.merge(plain(raw)) { _, b in b }
                t["cwd"] = Demo.dir + (raw["folder"] as? String ?? "")
                t["updatedAt"] = now - ago(raw)
                if let r = Demo.num(raw["remindInDays"]) { t["remindAt"] = at9(r) }
                if let p = Demo.num(raw["pinnedAgo"]) { t["pins"] = ["": now - p] }
                tasks.append(t)
            }
            events = d["events"] as? [String: [Obj]] ?? [:]
            for (id, ms) in d["working"] as? Obj ?? [:] { if let ms = Demo.num(ms) { workUntil[id] = now + ms } }
            groups = d["todoGroups"] as? [Obj] ?? []
            todos = (d["todos"] as? [Obj] ?? []).map { raw in
                var t = plain(raw)
                t["at"] = now - ago(raw)
                if let day = due(raw) { t["due"] = day }
                if let done = Demo.num(raw["doneAgo"]) { t["doneAt"] = now - done }
                return t
            }
            issueGroups = d["issueGroups"] as? [Obj] ?? []
            issueLabels = d["issueLabels"] as? [Obj] ?? []
            issues = (d["issues"] as? [Obj] ?? []).map { raw in
                var i: Obj = ["creator": "demo"]
                i.merge(plain(raw)) { _, b in b }
                let a = ago(raw)
                i["at"] = now - a
                i["updatedAt"] = now - a
                i["order"] = -a
                if let day = due(raw) { i["due"] = day }
                if let done = Demo.num(raw["doneAgo"]) { i["doneAt"] = now - done }
                return i
            }
            if UserDefaults.standard.bool(forKey: "demoProjects") {
                projects = ["sort": "folders",
                            "projects": [["id": "p1", "name": "Public API", "cwd": Demo.dir + "api",
                                          "instructions": "Every change ships with a test. Keep the public API backwards compatible; deprecate before removing."],
                                         ["id": "p2", "name": "Company admin", "cwd": Demo.dir + "admin"],
                                         ["id": "p3", "name": "Website"]],
                            "taskProjects": ["t1": "p1", "t5": "p1", "t4": "p1", "t2": "p2", "t12": "p2", "t7": "p2", "a1": "p1"]]
                projectArchive = [["id": "a1", "title": "Document the v2 endpoints", "cwd": Demo.dir + "api", "status": "archived", "busy": false,
                                   "updatedAt": now - 3 * 86_400_000, "archivedAt": now - 3 * 86_400_000]]
            }
            func user(_ id: String, _ text: String) -> Obj { ["id": id, "at": 1, "kind": "user", "text": text, "by": "person", "mode": "continue"] }
            func said(_ id: String, _ text: String) -> Obj { ["id": id, "at": 2, "kind": "assistant", "text": text] }
            func step(_ id: String, _ name: String, _ args: String, _ result: String? = nil, summary: String? = nil) -> Obj {
                var e: Obj = ["id": id, "at": 2, "kind": "tool", "name": name, "summary": summary ?? args, "args": args]
                if let result { e["result"] = result }
                return e
            }
            if UserDefaults.standard.bool(forKey: "demoTeam") { team(now) }
            // `-demoLong 1` (ScrollPerfTests, the CI's scroll measurement): a long chat of 80 rows (markdown, code,
            // tables, tool steps) on top, and 40 more tasks, so both the chat and the list scroll for a while.
            if UserDefaults.standard.bool(forKey: "demoLong") {
                let areas = ["billing", "search", "onboarding", "the API", "sign-in", "exports", "the mobile app", "settings"]
                var long: [Obj] = [user("l0", "Write the release notes for v2.5 from the merged pull requests, one section per area.")]
                // `-demoLongCount <n>` (TypingPerfTests / ChatListTests): n sections instead of 16, five rows each.
                let sections = max(16, UserDefaults.standard.integer(forKey: "demoLongCount"))
                for k in 0 ..< sections {
                    let area = areas[k % areas.count]
                    long.append(step("l\(k)r", "Read", #"{"file_path":"/home/alice/Source/web-app/CHANGELOG.md"}"#, "412 lines", summary: "CHANGELOG.md"))
                    long.append(step("l\(k)b", "Bash", "git log --oneline v2.4..HEAD -- \(area)",
                                     (1 ... 6).map { "a1b2c3\($0) Fix \(area) step \($0)" }.joined(separator: "\n")))
                    let head = area.prefix(1).uppercased() + String(area.dropFirst())
                    var text = "## \(head)\n\n"
                    text += "**\(k + 3) changes** since v2.4. The ones people notice:\n\n"
                    text += "- Faster loading of `\(area)` pages, about **2x** on a slow phone\n- A clearer error when a request fails, with a *Try again* button\n- Fixed: the list jumped after an update ([#\(1200 + k)](https://example.com/pr/\(1200 + k)))\n\n"
                    if k % 2 == 0 { text += "```ts\nexport function load(id: string) {\n  return api.get(`/\(k)/${id}`, { cache: 'no-store' });\n}\n```\n\n" }
                    if k % 4 == 1 { text += "| Change | Before | After |\n| --- | --- | --- |\n| First load | 1.8 s | 0.9 s |\n| Memory | 210 MB | 160 MB |\n\n" }
                    text += "> Next: the migration notes for \(area)."
                    if k == 0 { text += "\n\nAnchor token: v25-needle-top." }
                    long.append(said("l\(k)s", text))
                    long.append(step("l\(k)e", "Edit", #"{"file_path":"/home/alice/Source/web-app/docs/release-2.5.md"}"#, "Updated", summary: "release-2.5.md"))
                    long.append(k % 3 == 0 ? user("l\(k)u", "Good. Keep it short for \(area).") : said("l\(k)n", "Section \(k + 1) of \(sections) is written."))
                }
                long.append(said("lend", "That is the whole release, ready for a read."))
                // `-demoQuoteFar 1` (ChatListTests): newest reply quotes the opening message (`l0`) near the top.
                if UserDefaults.standard.bool(forKey: "demoQuoteFar") {
                    long.append(said("lquotefar", "[Replying to my message]\n> Write the release notes for v2.5 from the merged pull requests, one section per area.\n\nDouble-checked the opening request at the top."))
                }
                // `-demoTallCard 1` (ChatHoldTests): the long chat ends with an open card taller than the screen.
                if UserDefaults.standard.bool(forKey: "demoTallCard") {
                    let parts = areas.map { "**\($0.prefix(1).uppercased() + $0.dropFirst()):** the notes for \($0) are written and checked against the merged pull requests. Nothing in them needs a decision from you." }
                    long.append(["id": "ltall", "at": 3, "kind": "ask", "question": "Publish the v2.5 release notes now?",
                                 "context": parts.joined(separator: "\n\n"),
                                 "options": [["label": "Publish now", "description": "The notes go live on the changelog page"],
                                             ["label": "Wait for the migration notes", "description": "They come tomorrow"]]])
                }
                events["t9"] = long
                let wait = UserDefaults.standard.double(forKey: "demoIncoming")
                if wait > 0 { incoming = [now + wait * 1000, now + (wait + 4) * 1000, now + (wait + 8) * 1000] }
                let patchDelay = UserDefaults.standard.double(forKey: "demoPatchOld")
                if patchDelay > 0 { patchOldAt = now + patchDelay * 1000 }
                let busy = UserDefaults.standard.double(forKey: "demoBusy")
                if busy > 0 {
                    busyUntil = now + busy * 1000
                    busyRowAt = now
                }
                let streamGrow = UserDefaults.standard.double(forKey: "demoStreamGrow")
                if streamGrow > 0 {
                    Task { @MainActor in TypingProbe.streamGrow("t9", after: streamGrow) }
                }
                tasks.insert(["id": "t9", "title": "Write the v2.5 release notes", "cwd": Demo.dir + "web-app",
                              "status": busy > 0 ? "working" : "input", "busy": busy > 0,
                              "updatedAt": now - 20_000, "preview": "That is the whole release, ready for a read."], at: 0)
                if busy > 0 { Task { @MainActor in TypingProbe.busyText("t9") } }
                let jobs = ["Check the invoices", "Answer the support mail", "Update the docs", "Review the pull request", "Plan the sprint"]
                for i in 0 ..< 40 {
                    let id = "lt\(i)"
                    task(id, "\(jobs[i % jobs.count]) #\(i + 1)", ["api", "web-app", "docs", "infra", "admin"][i % 5], Double(40 + i * 30) * 60_000,
                         ["preview": "Done. Take a look when you have a minute.", "pending": "done"])
                    events[id] = [said(id + "a", "Done. Take a look when you have a minute.")]
                }
            }
        }

        /// The shared-server flavour: Bob and Carol, Alice's Bot with Bob on its team, and Bob's Bot offered to Alice.
        private func team(_ now: Double) {
            me["multiplayer"] = true
            me["caps"] = ["vault": false, "logins": false, "bots": true]
            people = [["id": "demo", "name": "Alice"], ["id": "bob", "name": "Bob"], ["id": "carol", "name": "Carol"]]
            for i in tasks.indices where tasks[i]["owner"] == nil { tasks[i]["owner"] = "demo" }
            let jobs: Obj = ["jobs": [["id": "rj1", "cron": "0 */3 * * *", "about": "CI on the trunk, open fix PRs, the last deploy", "nextRunAt": now + 5_400_000]]]
            tasks.insert(["id": "b1", "title": "Release Manager", "cwd": Demo.dir + "web-app", "status": "input", "busy": false, "updatedAt": now - 40_000, "owner": "demo",
                          "workflow": jobs,
                          "bot": ["name": "Release Manager", "face": "g:planet:blue", "job": "Keep the trunk green and ship: fix failing CI, write release notes, check every deploy.",
                                  "budget": 0, "level": 2, "company": "Acme", "unit": "Engineering / Platform", "team": ["bob"], "manager": "bob", "notify": "manager",
                                  "metric": ["text": "Trunk green 6 days · v2.4 shipped", "at": now]]], at: 0)
            tasks.insert(["id": "b2", "title": "Inbound Manager", "cwd": Demo.dir + "docs", "status": "input", "busy": false, "pending": "ask", "asking": true,
                          "updatedAt": now - 20_000, "owner": "bob", "ownerOffer": ["to": "demo", "from": "bob", "at": now - 25_000],
                          "preview": "Take over Inbound Manager?",
                          "bot": ["name": "Inbound Manager", "face": "g:coffee:teal", "job": "Answer support mails, contact forms and new leads fast and well.",
                                  "budget": 0, "level": 0, "company": "Acme", "unit": "Customers", "team": ["demo"],
                                  "metric": ["text": "14 mails answered today", "at": now]]], at: 1)
            events["b1"] = [["id": "rb1", "at": now - 40_000, "kind": "assistant", "text": "Wake-up done: the trunk is green, v2.4 is live and its release notes are in the changelog."]]
            events["b2"] = [
                ["id": "ib1", "at": now - 60_000, "kind": "assistant", "text": "Morning round done: 14 mails answered, 2 leads added to the CRM, one bug filed as an issue."],
                ["id": "ib2", "at": now - 25_000, "kind": "activity", "act": "schedule", "text": "Offered to Alice: it is theirs once they take it over", "who": "Bob"],
                ["id": "ib3", "at": now - 25_000, "kind": "ask", "question": "Take over Inbound Manager?",
                 "context": "Bob hands this Bot over to you. It then runs as you, with your accounts and logins; its cards, approvals and to-dos come to you, and Bob leaves it. The open chats it started for Bob come along. Its routines pause: resume them after a look.",
                 "options": [["label": "Take it over", "reply": Takeover.yes], ["label": "No", "reply": Takeover.no]],
                 "links": [Any](), "commands": [Any](), "proposal": ["kind": "takeover", "to": "demo", "from": "bob"]],
            ]
        }

        /// The Bots with their stats, as GET /api/bots sends them (a demo has no spend).
        // An idle assistant appears in Bots but is absent from the list returned by /api/tasks.
        var assistant: Obj {
            ["id": "demo-pa", "channel": "whatsapp", "title": "Personal Assistant chat", "cwd": Demo.dir,
             "owner": "demo", "status": "input", "busy": false, "updatedAt": 1]
        }

        var bots: [Obj] {
            var rows = tasks.compactMap { t -> Obj? in
                guard let bot = t["bot"] as? Obj else { return nil }
                return ["id": t["id"] ?? "", "title": t["title"] ?? "", "bot": bot, "spent": 0, "budget": bot["budget"] ?? 0, "budgetState": "ok",
                        "shipped": 3, "needsYou": t["asking"] as? Bool == true, "working": t["busy"] as? Bool == true, "lastWake": t["updatedAt"] ?? 0] as Obj
            }
            if UserDefaults.standard.bool(forKey: "demoAssistant") {
                var row = assistant
                row["bot"] = ["name": "Personal Assistant", "face": "🤖", "job": "Daily summary", "budget": 0, "level": 1] as Obj
                row.merge(["spent": 0, "budget": 0, "budgetState": "ok", "shipped": 0, "needsYou": false, "working": false]) { _, new in new }
                rows.insert(row, at: 0)
            }
            return rows
        }

        /// A Bot's offer ends: taken over (Alice owns it now) or declined; its card closes.
        func endOffer(_ ti: Int, taken: Bool, _ now: Double) {
            guard let id = tasks[ti]["id"] as? String else { return }
            let from = (tasks[ti]["ownerOffer"] as? Obj)?["from"] as? String
            tasks[ti]["ownerOffer"] = NSNull()
            tasks[ti].merge(["pending": NSNull(), "asking": false, "preview": NSNull()]) { _, x in x }
            if taken, var bot = tasks[ti]["bot"] as? Obj {
                tasks[ti]["owner"] = "demo"
                // The old owner stays on its team; the new owner is no longer on it (server handover.ts).
                bot["team"] = ((bot["team"] as? [String] ?? []).filter { $0 != "demo" }) + [from].compactMap { $0 }
                tasks[ti]["bot"] = bot
            }
            var list = events[id] ?? []
            for i in list.indices where (list[i]["proposal"] as? Obj)?["kind"] as? String == "takeover" && list[i]["answered"] as? Bool != true {
                list[i]["answered"] = true
                list[i]["closed"] = taken ? "Taken over." : "The offer ended."
            }
            n += 1
            list.append(["id": "act\(n)", "at": now, "kind": "activity", "act": "schedule", "who": "Alice",
                         "text": taken ? "Alice took over the Bot" : "Alice said no to the handover"])
            events[id] = list
        }

        func index(_ id: String?) -> Int? { tasks.firstIndex { $0["id"] as? String == id } }

        /// The card payment of "Renew the domain", asked once when its chat is first opened (as login_fill/card_fill
        /// would), the same demo moment as Android's Demo.kt askToPay. The open is the chat's "seen" (TaskDetailView
        /// marks an unread task read), not a read of its events: ChatCache.prefetch reads the newest chats right after
        /// launch, and the popup then lay over the list and every other chat (ScrollPerfTests.testChatOpen).
        func askToPay(_ now: Double) {
            guard grants.isEmpty else { return }
            let shown: Obj = ["v": 2, "kind": "logins-release", "id": "demo-pay", "rev": 1, "person": "demo", "task": "Renew the domain",
                              "reason": "Renew example.com for one year", "minutes": 0, "sites": ["registrar.example"],
                              "vaults": ["private": ["name": "Private", "account": ""]],
                              "items": [["vault": "private", "id": "card1", "title": "Company Visa", "host": "registrar.example", "last4": "4242"]],
                              "card": ["amount": "$12.00", "submit": true]]
            let signText = (try? JSONSerialization.data(withJSONObject: shown)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
            grants.append(["id": "demo-pay", "taskId": "t12", "taskTitle": "Renew the domain", "reason": "Renew example.com for one year",
                           "sites": ["registrar.example"],
                           "items": [["vault": "private", "id": "card1", "title": "Company Visa", "host": "registrar.example"]],
                           "vaults": ["private"], "minutes": 0, "state": "pending", "rev": 1, "kind": "card", "amount": "$12.00", "submit": true,
                           "fills": [Any](), "signText": signText, "requestedAt": now])
        }
    }

    struct Failure: Error { let code: Int; let message: String }

    /// Start the demo again from its sample tasks (each time it is opened).
    static func reset() {
        lock.lock(); defer { lock.unlock() }
        state = State(now: Date().timeIntervalSince1970 * 1000)
    }

    /// One call of the phone listener, answered here: the JSON the server would send.
    static func handle(path: String, method: String, body: Data?) throws -> Data {
        lock.lock(); defer { lock.unlock() }
        let now = Date().timeIntervalSince1970 * 1000
        let s = state ?? State(now: now)
        state = s
        finishWork(s, now)
        let url = String(path.split(separator: "?", maxSplits: 1).first ?? "")
        let p = url.split(separator: "/").map(String.init)
        func q(_ name: String) -> String? { URLComponents(string: path)?.queryItems?.first { $0.name == name }?.value }
        if method == "GET", url.hasPrefix("/connectors/"), let svg = Self.icons[String(url.dropFirst("/connectors/".count))] { return Data(svg.utf8) }
        if method == "GET" {
            switch url {
            case "/api/tasks/demo-pa" where UserDefaults.standard.bool(forKey: "demoAssistant"): return encode(s.assistant)
            case "/api/tasks":
                // A project's chats (the archived ones too): GET /api/tasks?project=<id>.
                if let pid = q("project") {
                    let member = (s.projects?["taskProjects"] as? [String: String]) ?? [:]
                    return encode((s.tasks + s.projectArchive).filter { member[$0["id"] as? String ?? ""] == pid })
                }
                return encode(s.tasks)
            case "/api/projects":
                if let info = s.projects { return encode(info) }
                throw Failure(code: 404, message: tr("Not in the demo"))
            case "/api/tasks/archive": return encode(["tasks": s.tasks.filter { $0["status"] as? String == "archived" }, "next": NSNull()] as [String: Any])
            case "/api/me": return encode(s.me)
            case "/api/models": return encode([["provider": "claude", "id": "opus", "label": "Opus 5.6", "isDefault": true, "options": Self.opusOptions], ["provider": "claude", "id": "sonnet", "label": "Sonnet 5.6"]])
            case "/api/todos": return encode(["todos": s.todos, "groups": s.groups])
            case "/api/issues": return encode(["issues": s.issues, "groups": s.issueGroups, "labels": s.issueLabels, "people": s.people, "me": "demo"])
            case "/api/bots": return encode(s.me["multiplayer"] as? Bool == true ? s.bots : [Any]())
            case "/api/people": return encode(s.people)
            case "/api/profile-picture":
                if s.me["multiplayer"] as? Bool == true { return encode(s.profilePicture) }
                throw Failure(code: 404, message: tr("Not in the demo"))
            // The demo's server browser: sample pages in the live view (DemoLive.swift), as on Android.
            case "/api/browser": return encode(["enabled": true, "profiles": [["name": "demo", "state": "running"]]])
            case "/api/bug-reports": return encode(["sending": false, "offers": s.bugOffers, "reports": s.reports, "repo": "dreamshiftdev/dreamshift"])
            case "/api/accounts": return encode([["id": "a1", "email": "alice@example.com", "plan": "Max", "active": true,
                                                  "usage": ["fiveHour": ["pct": 42, "resetsAt": now + 2 * 3_600_000], "sevenDay": ["pct": 71, "resetsAt": now + 3 * 86_400_000]]]])
            case "/api/providers": return encode(["providers": [["id": "claude", "kind": "claude", "name": "Claude", "ready": true, "status": "ok"]]])
            case "/api/settings/favorites": return encode(["favorites": s.me["favorites"] ?? [Any]()])
            // `-todoStyle advanced` (simulator shots, SHOTS_ONLY=issues): the To-dos tab's Linear-like view; else simple.
            case "/api/settings/personal": return encode(["smartOrder": false, "bots": true, "onlyMine": false, "sameTask": false, "quietFyi": false,
                                                          "fullContext": false, "todoStyle": UserDefaults.standard.string(forKey: "todoStyle") ?? "simple", "doneWindow": "14d", "agentTodos": "ask"])
            case "/api/usage": return usage(now)
            case "/api/folders": return encode(["api", "web-app", "admin", "infra", "docs"].enumerated().map { ["path": dir + $1, "recent": $0 < 2] })
            case "/api/places": return encode([["id": "auto", "name": "Auto", "default": true], ["id": "mac", "name": "This server", "default": false, "tasks": 3, "status": ["ok": true, "memAvailableMb": 41_000, "memTotalMb": 64_000]], ["id": "laptop", "name": "Your computer", "mac": true, "default": false, "tasks": 1, "status": ["ok": true, "memAvailableMb": 9_000, "memTotalMb": 16_000]], ["id": "build", "name": "Build server", "ssh": "ci@build.example.com", "default": false, "tasks": 0, "status": ["ok": true, "memAvailableMb": 30_000, "memTotalMb": 32_000]], ["id": "old", "name": "Old box", "ssh": "me@old.example.com", "default": false, "tasks": 0, "status": ["ok": false, "error": "Not reachable"]]])
            case "/api/mesh": return encode(["on": true, "devices": [["id": "1", "name": "work-laptop", "ip": "100.64.0.2", "online": true], ["id": "2", "name": "phone", "kind": "phone", "ip": "100.64.0.3", "online": false, "lastSeen": "2026-12-01T09:00:00Z"]]])
            case "/api/vault":
                let work: Obj = ["slug": "op-work", "name": "Work", "tier": "free", "items": 48, "manager": "onepassword"]
                let vaults: [Any] = Self.lists ? [work] : []
                return encode(["providers": [Any](), "accounts": [Any](), "grants": [Any](),
                               "logins": ["person": "demo", "minutes": 120, "vaults": vaults, "grants": s.grants] as [String: Any]])
            // Connectors with Connect a service (server/routes/logins.ts `catalogFor`), and the brief a Connect starts.
            case "/api/logins": return encode(Self.logins(now))
            case "/api/secrets" where Self.lists: return encode(Self.secrets(now))
            case "/api/mac" where Self.lists: return encode(Self.mac(now))
            case "/api/passwords" where Self.lists: return encode(Self.passwords())
            case "/api/vault/passwords" where Self.lists: return encode(["person": "demo", "vaults": Self.ownVaults()])
            case "/api/logins/summary": return encode(["broken": 0])
            case "/api/connectors/prompt":
                let title = (Self.catalogEntries.first { $0["id"] as? String == q("id") }?["title"] as? String) ?? "it"
                return encode(["prompt": "Connect \(title) as a connector for all my agents."])
            // The one catalog (server/routes/connectorcatalog.ts): made-up entries of every source, filtered and counted
            // like the server does it.
            case "/api/connectors/catalog":
                return encode(Self.catalogPage(q: q("q") ?? "", source: q("source") ?? "", kind: q("kind") ?? "", category: q("category") ?? "", cursor: q("cursor")))
            default:
                if p.count == 4, p[1] == "tasks", p[3] == "events" { return encode(s.events[p[2]] ?? []) }
                throw Failure(code: 404, message: tr("Not in the demo"))
            }
        }
        let b = (body.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? Obj) ?? [:]
        switch url {
        case "/api/push", "/api/push/remove": return ok
        // Connect in the demo: added at once, nothing signs in (as the server's demo); a Dreamshift for one person
        // (`-demoSingleUser 1`) answers a sign-in with the kit's command.
        case "/api/connectors/connect":
            let id = b["id"] as? String ?? "connector"
            let name = id.split(separator: "/").last.map(String.init) ?? id
            if Self.singleUser { return encode(["name": name, "next": "signin", "command": "taskdesk login \(name)"]) } // i18n-ignore: a command
            return encode(["name": name, "next": "done"])
        case "/api/profile-picture":
            s.profilePicture["mode"] = "upload"
            return encode(s.profilePicture)
        case "/api/settings/working-chip": s.me["workingChip"] = b["on"] as? Bool == true; return encode(["on": s.me["workingChip"]!])
        case "/api/settings/voice": return encode(["on": false])
        case "/api/settings/chat-steps":
            let m = b["mode"] as? String
            s.me["chatSteps"] = m ?? "fold"
            if let m { s.me["chatStepsSet"] = m } else { s.me.removeValue(forKey: "chatStepsSet") }
            return encode(["mode": m.map { $0 as Any } ?? NSNull(), "effective": s.me["chatSteps"]!])
        case "/api/settings/favorites": s.me["favorites"] = b["favorites"] ?? [Any](); return encode(["favorites": s.me["favorites"]!])
        case "/api/settings/language": s.me["language"] = b["language"] as? String ?? "en"; return encode(["language": s.me["language"]!])
        // Bug reports: nothing leaves the demo; a sent one shows in the list as kept.
        case "/api/settings/bug-offers": s.bugOffers = b["on"] as? Bool == true; return encode(["on": s.bugOffers])
        case "/api/bug-reports/preview":
            var r = b; r["screenshot"] = nil; r["schema"] = "taskdesk.bug-report/1"
            let text = (b["text"] as? String) ?? ""
            let title = text.split(separator: "\n").first.map(String.init) ?? "Bug" // i18n-ignore: demo data
            let issueURL = "https://github.com/dreamshiftdev/dreamshift/issues/new?title=" + (title.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")
            return encode(["report": r, "sending": false, "issue": ["title": title, "body": text, "url": issueURL]])
        case "/api/bug-reports/github":
            let text = b["text"] as? String ?? ""
            let t = githubTask(s, now, text)
            s.n += 1
            s.reports.insert(["id": "demo-\(s.n)", "at": now, "kind": b["kind"] ?? "bug", "source": "manual", "status": "github", "text": String(text.prefix(140)), "githubTask": t], at: 0)
            return encode(["ok": true, "task": t])
        case "/api/bug-reports":
            s.n += 1
            let id = "demo-\(s.n)"
            s.reports.insert(["id": id, "at": now, "kind": b["kind"] ?? "bug", "source": "manual", "status": "kept", "text": String((b["text"] as? String ?? "").prefix(140))], at: 0)
            return encode(["id": id, "status": "kept"])
        case "/api/upload": return encode(["path": "/home/alice/.taskdesk/uploads/" + (q("name") ?? "file"), "name": q("name") ?? "file", "size": 0])
        case "/api/voice", "/api/dictate", "/api/dictate/cleanup": throw Failure(code: 400, message: tr("Voice is off in the demo."))
        case "/api/tasks":
            let t = newTask(s, now, (b["prompt"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "New chat", b["cwd"]) // i18n-ignore: demo data
            // New task in a project: it goes into it.
            if let pid = b["projectId"] as? String, var info = s.projects, var member = info["taskProjects"] as? [String: String], let id = t["id"] as? String {
                member[id] = pid
                info["taskProjects"] = member
                s.projects = info
            }
            return encode(t)
        default: break
        }
        // Issues: a new one goes into the backlog (or to the person); changes merge in, "title" is the text.
        if p.count >= 2, p[1] == "issues" {
            if p.count == 3, p[2] == "labels", method == "POST" {
                guard let n = IssueRules.cleanName(b["name"] as? String, max: 30) else { throw Failure(code: 400, message: tr("A label needs a name.")) }
                // The server's rule (server/issues.ts setLabel): a rename onto a label there already merges into that one,
                // with its own spelling, and a to-do keeps it once.
                func same(_ a: Any?, _ c: String) -> Bool { (a as? String)?.lowercased() == c.lowercased() }
                let wasIdx = (b["was"] as? String).flatMap { w in s.issueLabels.firstIndex { same($0["name"], w) } }
                var idx = s.issueLabels.firstIndex { same($0["name"], n) } ?? wasIdx
                if let wi = wasIdx, let old = s.issueLabels[wi]["name"] as? String, old != n {
                    let next = idx.flatMap { $0 != wi ? s.issueLabels[$0]["name"] as? String : nil } ?? n
                    for k in s.issues.indices {
                        guard let labels = s.issues[k]["labels"] as? [String], labels.contains(where: { same($0, old) }) else { continue }
                        var seen = Set<String>()
                        s.issues[k]["labels"] = labels.map { same($0, old) || same($0, next) ? next : $0 }.filter { seen.insert($0).inserted }
                    }
                    if idx == wi { s.issueLabels[wi]["name"] = n } else {
                        s.issueLabels.remove(at: wi)
                        idx = s.issueLabels.firstIndex { same($0["name"], next) }
                    }
                }
                if idx == nil {
                    s.issueLabels.append(["name": n, "color": IssueRules.nextColor(s.issueLabels.compactMap { $0["color"] as? String })])
                    idx = s.issueLabels.count - 1
                }
                if let c = b["color"] as? String, Self.isColor(c) { s.issueLabels[idx!]["color"] = c.lowercased() }
                return encode(s.issueLabels[idx!])
            }
            if p.count == 4, p[2] == "labels", method == "DELETE" {
                let name = (p[3].removingPercentEncoding ?? p[3]).lowercased()
                s.issueLabels.removeAll { ($0["name"] as? String)?.lowercased() == name }
                for idx in s.issues.indices {
                    if let labels = s.issues[idx]["labels"] as? [String] {
                        s.issues[idx]["labels"] = labels.filter { $0.lowercased() != name }
                    }
                }
                return ok
            }
            if p.count == 3, p[2] == "groups", method == "POST" {
                guard let n = IssueRules.cleanName(b["name"] as? String, max: 40) else { throw Failure(code: 400, message: tr("A group needs a name.")) }
                if let existing = s.issueGroups.first(where: { ($0["name"] as? String)?.lowercased() == n.lowercased() }) { return encode(existing) }
                // The server's rule (server/issues.ts addGroupTo): a typed key when it is free and valid, else one from the name.
                let taken = s.issueGroups.compactMap { $0["key"] as? String }
                let typed = (b["key"] as? String)?.uppercased() ?? ""
                let key = IssueRules.isGroupKey(typed) && !taken.contains(typed) ? typed : IssueRules.groupKeyFor(n, taken: taken)
                let color = (b["color"] as? String).flatMap { Self.isColor($0) ? $0.lowercased() : nil } ?? IssueRules.nextColor(s.issueGroups.compactMap { $0["color"] as? String })
                s.n += 1
                let g: Obj = ["id": "ig\(s.n)", "name": n, "color": color, "key": key, "owner": "demo", "shared": (b["shared"] as? Bool) ?? true] // i18n-ignore
                s.issueGroups.append(g)
                return encode(g)
            }
            if p.count == 4, p[2] == "groups", method == "POST" {
                guard let gi = s.issueGroups.firstIndex(where: { $0["id"] as? String == p[3] }) else { throw Failure(code: 404, message: tr("Not in the demo")) }
                // The server's answers (server/issues.ts updateGroup), also when it refuses.
                if b["name"] != nil {
                    guard let n = IssueRules.cleanName(b["name"] as? String, max: 40) else { throw Failure(code: 400, message: tr("A group needs a name.")) }
                    if s.issueGroups.enumerated().contains(where: { $0.offset != gi && ($0.element["name"] as? String)?.lowercased() == n.lowercased() }) {
                        throw Failure(code: 400, message: tr("There is a group \"{name}\" already.", ["name": n]))
                    }
                    s.issueGroups[gi]["name"] = n
                }
                if let c = b["color"] as? String, Self.isColor(c) { s.issueGroups[gi]["color"] = c.lowercased() }
                if let sh = b["shared"] as? Bool { s.issueGroups[gi]["shared"] = sh }
                if let rawK = b["key"] as? String {
                    let k = rawK.trimmingCharacters(in: .whitespaces).uppercased()
                    let gid = s.issueGroups[gi]["id"] as? String
                    if k != s.issueGroups[gi]["key"] as? String {
                        guard IssueRules.isGroupKey(k) else { throw Failure(code: 400, message: tr("A key is 1 to 6 capital letters or digits, starting with a letter (e.g. TD).")) }
                        if s.issueGroups.enumerated().contains(where: { $0.offset != gi && $0.element["key"] as? String == k })
                            || s.issues.contains(where: { $0["group"] as? String != gid && ($0["key"] as? String ?? "").hasPrefix(k + "-") }) {
                            throw Failure(code: 400, message: tr("The key {key} is taken.", ["key": k]))
                        }
                        for idx in s.issues.indices where s.issues[idx]["group"] as? String == gid {
                            if let oldKey = s.issues[idx]["key"] as? String, let num = oldKey.split(separator: "-").last {
                                s.issues[idx]["key"] = "\(k)-\(num)"
                            }
                        }
                        s.issueGroups[gi]["key"] = k
                    }
                }
                return encode(s.issueGroups[gi])
            }
            if p.count == 4, p[2] == "groups", method == "DELETE" {
                s.issueGroups.removeAll { $0["id"] as? String == p[3] }
                for idx in s.issues.indices where s.issues[idx]["group"] as? String == p[3] { s.issues[idx]["group"] = NSNull() }
                return ok
            }
            if p.count == 3, p[2] == "restore", method == "POST" {
                let id = ((b["issue"] as? Obj)?["id"] as? String) ?? (b["id"] as? String)
                guard let id, var i = s.removedIssues.removeValue(forKey: id) else { throw Failure(code: 404, message: tr("No such issue.")) }
                if let gid = i["group"] as? String, !s.issueGroups.contains(where: { $0["id"] as? String == gid }) { i["group"] = NSNull() }
                i["updatedAt"] = now
                s.issues.append(i)
                return encode(i)
            }
            var f = b
            if let t = f.removeValue(forKey: "title") { f["text"] = t }
            f["tidy"] = nil
            if p.count == 2 {
                s.n += 1
                // In the first group of demo.json, with that group's key.
                let g = s.issueGroups.first
                var i: Obj = ["id": "i\(s.n)", "key": "\(g?["key"] as? String ?? "CO")-\(s.n)", "status": "backlog", "priority": 0, "labels": [String](), "group": g?["id"] ?? NSNull(), "assignee": NSNull(), "creator": "demo", "at": now, "updatedAt": now, "order": -now]
                i.merge(f) { _, x in x }
                s.issues.append(i)
                return encode(i)
            }
            guard let i = s.issues.firstIndex(where: { $0["key"] as? String == p[2] || $0["id"] as? String == p[2] }) else { throw Failure(code: 404, message: tr("No such issue.")) }
            if method == "DELETE" {
                let removed = s.issues.remove(at: i)
                if let id = removed["id"] as? String { s.removedIssues[id] = removed }
                return ok
            }
            if f["status"] as? String == "done" { f["doneAt"] = now }
            f["updatedAt"] = now
            s.issues[i].merge(f) { _, x in x }
            return encode(s.issues[i])
        }
        // An approval decided in the demo: nothing is paid, the task says so (as Android's Demo.kt).
        if p.count == 5, p[1] == "vault", p[2] == "logins", let i = s.grants.firstIndex(where: { $0["id"] as? String == p[3] }) {
            let ok = p[4] == "approve"
            s.grants[i]["state"] = ok ? "active" : "denied"
            s.n += 1
            s.events["t12", default: []].append(["id": "r\(s.n)", "at": 6, "kind": "assistant", "text": ok
                ? "Paid $12.00. example.com now runs until next December. (In the demo nothing is paid.)"
                : "Not paid. The domain expires on Friday."])
            if let ti = s.index("t12") { s.tasks[ti].merge(["pending": "done", "asking": false, "preview": ok ? "Paid $12.00, renewed for a year." : "Not paid.", "updatedAt": now]) { _, x in x } }
            return encode(["grant": s.grants[i]])
        }
        if p.count >= 2, p[1] == "todos" {
            let id = p.count > 2 ? p[2] : nil
            if method == "DELETE" { s.todos.removeAll { $0["id"] as? String == id } }
            else if id == "groups" { return encode(["id": "g\(s.n + 1)", "name": IssueRules.cleanName(b["name"] as? String, max: 40) ?? "Group", "color": "#6b46c1"]) } // i18n-ignore: demo data
            else if id == nil { s.n += 1; var t: Obj = ["id": "o\(s.n)", "at": now]; t.merge(b) { _, x in x }; s.todos.append(t) }
            else if let i = s.todos.firstIndex(where: { $0["id"] as? String == id }) { s.todos[i].merge(b) { _, x in x } }
            return ok
        }
        guard p.count >= 4, p[1] == "tasks", let ti = s.index(p[2]) else { throw Failure(code: 404, message: tr("No such chat")) }
        let id = p[2]
        var list = s.events[id] ?? []
        func work() {
            s.tasks[ti].merge(["busy": true, "status": "working", "pending": NSNull(), "asking": false, "remindAt": NSNull(), "now": ["text": workingNow]]) { _, x in x }
            s.workUntil[id] = now + workMs
        }
        func answer(_ askId: Any?) { if let a = askId as? String, let i = list.firstIndex(where: { $0["id"] as? String == a }) { list[i]["answered"] = true } }
        let lastDone = list.lastIndex { $0["kind"] as? String == "done" }
        switch p[3] {
        case "reply" where b["text"] as? String == Takeover.yes || b["text"] as? String == Takeover.no:
            // The takeover card's buttons (server answerTakeover): the offer ends, no agent turn.
            s.events[id] = list
            s.endOffer(ti, taken: b["text"] as? String == Takeover.yes, now)
            list = s.events[id] ?? []
        case "take-bot":
            s.events[id] = list
            s.endOffer(ti, taken: b["no"] as? Bool != true, now)
            list = s.events[id] ?? []
        case "bot":
            // Bot settings: the fields given change; `owner` offers it (or, back to the owner, takes the offer back).
            guard var bot = s.tasks[ti]["bot"] as? Obj else { break }
            if b["off"] as? Bool == true { s.tasks[ti]["bot"] = NSNull(); break }
            for k in ["face", "name", "job", "budget", "level", "company", "unit", "team", "manager", "notify"] where b[k] != nil { bot[k] = b[k] }
            s.tasks[ti]["bot"] = bot
            if let o = b["owner"] as? String {
                if o == s.tasks[ti]["owner"] as? String { s.tasks[ti]["ownerOffer"] = NSNull() } else { s.tasks[ti]["ownerOffer"] = ["to": o, "from": "demo", "at": now] as Obj }
            }
        case "reply":
            answer(b["askId"])
            // An offer card's "Fix it on GitHub": the card is answered and a new task takes it to GitHub.
            if b["text"] as? String == "bug-github" { s.events[id] = list; return encode(["ok": true, "newTaskId": githubTask(s, now, "")]) }
            s.n += 1
            list.append(["id": "u\(s.n)", "at": now, "kind": "user", "text": b["text"] as? String ?? "", "by": "person", "mode": b["mode"] ?? "continue"])
            if b["mode"] as? String != "wait" { work() }
        case "next":
            guard let d = lastDone else { return ok }
            let steps = list[d]["nextSteps"] as? [Obj] ?? []
            let picked = (b["indices"] as? [Int]) ?? [b["index"] as? Int].compactMap { $0 }
            list[d]["chosen"] = picked.first ?? NSNull()
            if picked.count > 1 { list[d]["chosenMany"] = picked }
            let labels = picked.compactMap { $0 < steps.count ? steps[$0]["label"] as? String : nil }
            s.n += 1
            list.append(["id": "u\(s.n)", "at": now, "kind": "user", "by": "person", "mode": "continue",
                         "text": labels.count > 1 ? "Do all of these:\n" + labels.enumerated().map { "\($0 + 1). \($1)" }.joined(separator: "\n") : labels.first ?? ""])
            work()
        case "todo":
            if let d = lastDone, var todos = list[d]["todos"] as? [Obj], let i = b["index"] as? Int, i < todos.count {
                todos[i]["done"] = b["done"] as? Bool == true
                list[d]["todos"] = todos
                s.tasks[ti]["openTodos"] = todos.enumerated().filter { $1["done"] as? Bool != true }.map { ["i": $0, "text": $1["text"] ?? ""] }
            }
        case "explain":
            let i = b["index"] as? Int ?? 0
            s.n += 1
            list.append(["id": "x\(s.n)", "at": now, "kind": "assistant", "explain": true,
                         "text": (words["explain"] as? String ?? "").replacingOccurrences(of: "{n}", with: "\(i + 1)")])
        case "archive": s.tasks[ti].merge(["status": "archived", "pending": NSNull(), "busy": false, "archivedAt": now]) { _, x in x }
        case "unarchive": s.tasks[ti].merge(["status": "input", "pending": "done", "archivedAt": NSNull()]) { _, x in x }
        case "remind": s.tasks[ti]["remindAt"] = (b["until"] as? Double) ?? now + 86_400_000
        case "unremind": s.tasks[ti]["remindAt"] = NSNull()
        case "rename": s.tasks[ti]["title"] = b["title"] ?? s.tasks[ti]["title"]
        case "priority":
            if b["on"] as? Bool == true {
                let until: Any = (b["minutes"] as? Int).map { now + Double($0) * 60_000 } ?? NSNull()
                s.tasks[ti]["priority"] = ["at": now, "until": until] as Obj
            } else {
                s.tasks[ti]["priority"] = NSNull()
            }
        case "pin":
            // Single-user keys: the demo person is "".
            var pins = s.tasks[ti]["pins"] as? [String: Double] ?? [:]
            if b["on"] as? Bool == true { pins[""] = pins[""] ?? now } else { pins[""] = nil }
            s.tasks[ti]["pins"] = pins
        case "model": s.tasks[ti]["provider"] = b["provider"]; s.tasks[ti]["model"] = b["model"]
        case "traits": s.tasks[ti]["traits"] = (b["traits"] as? [String: Any]).flatMap { $0.isEmpty ? nil : $0 } ?? NSNull()
        case "stop":
            s.tasks[ti].merge(["busy": false, "status": "input", "pending": "stopped", "now": NSNull()]) { _, x in x }
            s.workUntil[id] = nil
        case "resume": work()
        case "seen" where id == "t12" && b["unread"] as? Bool != true: s.askToPay(now)
        default: break
        }
        s.events[id] = list
        s.tasks[ti]["updatedAt"] = now
        return ok
    }

    private static func newTask(_ s: State, _ now: Double, _ prompt: String, _ cwd: Any?) -> Obj {
        s.n += 1
        let id = "t\(s.n)"
        let t: Obj = ["id": id, "title": String((prompt.split(separator: "\n").first ?? "New chat").prefix(48)), "cwd": cwd as? String ?? dir + "api", // i18n-ignore: demo data
                      "status": "working", "busy": true, "updatedAt": now, "now": ["text": newTaskNow]]
        s.tasks.insert(t, at: 0)
        s.events[id] = [["id": "u\(s.n)", "at": now, "kind": "user", "text": prompt, "by": "person", "mode": "continue"]]
        s.workUntil[id] = now + workMs
        return t
    }

    /// The task "Take it to GitHub" starts; its id.
    private static func githubTask(_ s: State, _ now: Double, _ text: String) -> String {
        let prompt = "Prepare a public GitHub issue with steps to reproduce the bug." + (text.isEmpty ? "" : "\n\n\(text)")
        var t = newTask(s, now, prompt, dir + "taskdesk")
        t["title"] = "Bug report on GitHub"
        s.tasks[0] = t
        return t["id"] as! String
    }

    /// A task whose demo work is over comes back with a done card, as an agent would.
    private static func finishWork(_ s: State, _ now: Double) {
        while let at = s.incoming.first, at <= now {
            s.incoming.removeFirst()
            s.n += 1
            let k = s.incoming.count
            let row: Obj = k == 2 ? ["id": "in\(s.n)", "at": now, "kind": "tool", "name": "Bash", "summary": "git log --oneline -5", "args": "git log --oneline -5", "result": "a1b2c3d Fix"]
                : k == 1 ? ["id": "in\(s.n)", "at": now, "kind": "assistant", "text": "## Follow-up\n\nOne more change came in: **exports** now keep the column order.\n\n- Faster CSV export\n- A clearer error when a file is too big"]
                : ["id": "in\(s.n)", "at": now, "kind": "assistant", "text": "Added it to the notes."]
            s.events["t9", default: []].append(row)
            if let i = s.index("t9") { s.tasks[i]["updatedAt"] = now }
        }
        if s.patchOldAt > 0, now >= s.patchOldAt {
            s.patchOldAt = 0
            if var list = s.events["t9"] {
                let extra = (1 ... 12).map { "\n- Extra patched detail line \($0) added above the viewport." }.joined()
                for idx in list.indices {
                    if let id = list[idx]["id"] as? String, (id == "l0s" || id == "l1s" || id == "l2s"),
                       let text = list[idx]["text"] as? String {
                        list[idx]["text"] = text + extra
                    }
                }
                s.events["t9"] = list
                if let i = s.index("t9") { s.tasks[i]["updatedAt"] = now }
            }
        }
        if s.busyUntil > 0, now < s.busyUntil, now - s.busyRowAt >= 1500 {
            s.busyRowAt = now
            s.n += 1
            s.events["t9", default: []].append(["id": "busy\(s.n)", "at": now, "kind": "tool", "name": "Bash",
                                                "summary": "check step \(s.n)", "args": "check step \(s.n)", "result": "ok"])
            if let i = s.index("t9") { s.tasks[i]["updatedAt"] = now }
        }
        for (id, until) in s.workUntil where until <= now {
            s.workUntil[id] = nil
            guard let i = s.index(id), s.tasks[i]["busy"] as? Bool == true else { continue }
            let isBugReport = s.tasks[i]["title"] as? String == "Bug report on GitHub"
            // The `done` card of demo.json; a bug report's task offers no next steps.
            s.n += 1
            s.events[id, default: []].append([
                "id": "r\(s.n)", "at": now, "kind": "done",
                "summary": doneCard["summary"] ?? "",
                "links": [Any](), "todos": [Any](),
                "nextSteps": isBugReport ? [Any]() : (doneCard["nextSteps"] as? [Any] ?? [Any]()),
            ])
            s.tasks[i].merge(["busy": false, "status": "input", "pending": "done", "now": NSNull(), "preview": doneCard["preview"] ?? "", "updatedAt": now]) { _, x in x }
        }
    }

    /// Settings › AI cost in the demo: a week of sample numbers (three people, a Claude account on Max, a little
    /// OpenRouter pay per use and a local model).
    private static func usage(_ now: Double) -> Data {
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd"
        f.timeZone = TimeZone(identifier: "UTC")
        let days = (0 ..< 8).reversed().map { f.string(from: Date(timeIntervalSince1970: now / 1000 - Double($0) * 86_400)) }
        let perUse = [0.2, 0.6, 0.0, 0.9, 0.4, 0.8, 0.3, 0.2]
        // The work per day at API prices: it moves with what was done (the plan's fee would be flat).
        let claude = [31.0, 44.5, 27.2, 52.8, 38.1, 61.4, 22.9, 18.1]
        func share(_ id: String, _ label: String, _ cost: Double) -> Obj { ["id": id, "label": label, "cost": cost, "share": cost / 299.4] }
        // Who worked when: each day's work split over the three people, their tokens about 45K per dollar at API prices.
        let split: [String: [Double]] = ["alex": [0.6, 0.5, 0, 0.55, 0.6, 0.5, 0.7, 0.5], "sam": [0.4, 0.3, 0.6, 0.3, 0.25, 0.35, 0, 0.5], "robin": [0, 0.2, 0.4, 0.15, 0.15, 0.15, 0.3, 0]]
        func work(_ id: String, _ i: Int) -> Double { (claude[i] + perUse[i]) * (split[id]?[i] ?? 0) }
        func tokens(_ id: String) -> Double { (0 ..< days.count).reduce(0) { $0 + work(id, $1) * 45_000 } }
        func person(_ id: String, _ label: String, _ cost: Double) -> Obj { var o = share(id, label, cost); o["tokens"] = tokens(id); return o }
        return encode([
            "from": now - 7 * 86_400_000, "to": now, "days": 7, "scope": "all",
            "total": ["cost": 278.0, "paid": 50.0, "perUse": 3.4, "subscriptions": 46.6, "calls": 3120, "tokens": 0],
            "fees": [["id": "a1", "vendor": "claude", "label": "Claude subscription", "plan": "max_20x", "planName": "Max 20x", "source": "api", "monthly": 200.0, "inPeriod": 46.6]],
            "feesEditable": true,
            "plans": ["claude": ["fetched": now, "source": "claude.com/pricing"]],
            "providers": [
                ["kind": "claude", "label": "Claude", "paidAs": "subscription", "cost": 46.6, "perUse": 0.0, "subscriptions": 46.6, "share": 0.932, "calls": 2900, "value": 270.0],
                ["kind": "openrouter", "label": "OpenRouter", "paidAs": "perUse", "cost": 3.4, "perUse": 3.4, "subscriptions": 0.0, "share": 0.068, "calls": 180, "value": 3.4],
                ["kind": "ollama", "label": "Ollama", "paidAs": "local", "cost": 0.0, "perUse": 0.0, "subscriptions": 0.0, "share": 0.0, "calls": 40, "value": 0.0],
            ],
            "perDay": days.enumerated().map { i, d -> Obj in
                let ids = split.keys.filter { work($0, i) > 0 }
                return ["day": d, "cost": claude[i] + perUse[i], "byProvider": ["claude": claude[i], "openrouter": perUse[i]],
                        "byPerson": Dictionary(uniqueKeysWithValues: ids.map { ($0, work($0, i)) }), "tokensByPerson": Dictionary(uniqueKeysWithValues: ids.map { ($0, work($0, i) * 45_000) })]
            },
            "perPerson": [person("alex", "Alex", 160.0), person("sam", "Sam", 95.4), person("robin", "Robin", 44.0)],
            "perTask": [share("demo:1", "Fix the login redirect", 120.0), share("demo:2", "Nightly dependency check", 70.0), share("demo:3", "Weekly report for Alex", 50.0),
                        share("demo:4", "Release notes 0.4", 30.0), share("demo:5", "Translate the onboarding", 20.0), share("demo:6", "Research vector stores", 9.4)],
            "work": 299.4,
            "otherAgents": [Any](),
        ])
    }

    private static let ok = Data(#"{"ok":true}"#.utf8)
    /// The catalog's made-up entries in the server's order (by popularity): set up by Dreamshift, a team one, entries of
    /// GitHub's MCP Registry with their stars, and two of the official MCP Registry (they show only with a search).
    /// Icons for some, a letter for the rest.
    private static let catalogEntries: [Obj] = [
        catalogEntry("linear", "Linear", "Issues, projects and cycles", publisher: ["name": "Linear", "domain": "linear.app"], icon: "/connectors/linear.svg", category: "tasks", source: "dreamshift", kind: "oauth", tools: 23, connected: ["linear"]),
        catalogEntry("notion", "Notion", "Pages and databases", publisher: ["name": "Notion", "domain": "notion.so"], icon: "/connectors/notion.svg", category: "work", source: "dreamshift", kind: "oauth", tools: 14),
        catalogEntry("github", "GitHub", "Repositories, issues and pull requests", publisher: ["name": "GitHub", "domain": "github.com"], icon: "/connectors/github.svg", category: "code", source: "dreamshift", kind: "account", tools: 41, connected: ["github"]),
        catalogEntry("slack", "Slack", "Channels and messages", publisher: ["name": "Slack", "domain": "slack.com"], icon: "/connectors/slack.svg", category: "work", source: "dreamshift", kind: "oauth", tools: 12),
        catalogEntry("sentry", "Sentry", "Errors and performance", publisher: ["name": "Sentry", "domain": "sentry.io"], icon: "/connectors/sentry.svg", category: "code", source: "dreamshift", kind: "key", tools: 9,
                     keys: [["name": "SENTRY_TOKEN", "label": "Auth token", "help": "Sentry › Settings › Account › Auth tokens", "url": "https://sentry.io/settings/account/api/auth-tokens/"]]),
        catalogEntry("crm", "Example CRM", "The team’s customer records", publisher: ["name": "Example Inc.", "domain": "example.com"], category: "sales", source: "team", kind: "key", tools: 6,
                     keys: [["name": "CRM_API_KEY", "label": "API key", "help": "Example CRM › Settings › API"]], vars: [["name": "REGION", "label": "Region", "help": "eu or us", "required": true, "default": "eu"]], accounts: true),
        catalogEntry("io.github.example/browser", "Browser", "Drive a web browser: open pages, click, fill forms", publisher: ["name": "Example Labs", "domain": "example.org"], category: "web", source: "github", kind: "none", tools: 21, stars: 21_400),
        catalogEntry("com.example.weather/weather", "Weather", "Forecasts for any place", publisher: ["name": "Example Weather", "domain": "weather.example.com"], category: "data", source: "github", kind: "none", tools: 3, stars: 3_412,
                     runs: ["where": "remote", "host": "mcp.weather.example.com"]),
        catalogEntry("com.example.maps/maps", "Maps", "Places and routes", publisher: ["name": "Example Maps", "domain": "maps.example.com"], category: "data", source: "github", kind: "key", tools: 7, stars: 1_180,
                     keys: [["name": "MAPS_KEY", "label": "API key", "help": "Example Maps › Developer › Keys", "url": "https://maps.example.com/keys"]],
                     runs: ["where": "local", "package": "npm @example/maps-mcp@1.2.0"]),
        catalogEntry("io.github.someone/notes", "Notes", "Notes from many apps", publisher: ["name": "someone"], category: "work", source: "registry", kind: "oauth", tools: 5),
        catalogEntry("io.example.relay/mail", "Mail relay", "Mail of many providers through one server", publisher: ["name": "Example Relay", "domain": "relay.example.net"], category: "work", source: "registry", kind: "oauth", tools: 11),
    ] // i18n-ignore: demo data

    private static func catalogEntry(_ id: String, _ title: String, _ about: String, publisher: Obj, icon: String? = nil, category: String, source: String, kind: String,
                                     tools: Int, stars: Int? = nil, keys: [Obj] = [], vars: [Obj] = [], accounts: Bool = false, connected: [String] = [],
                                     runs: Obj? = nil) -> Obj {
        var e: Obj = ["id": id, "name": id.split(separator: "/").last.map(String.init) ?? id, "title": title, "about": about, "publisher": publisher, "icon": icon.map { $0 as Any } ?? NSNull(),
                      "category": category, "source": source, "auth": ["kind": kind, "keys": keys], "vars": vars, "accounts": accounts, "tools": tools, "connected": connected]
        if let stars { e["stars"] = stars }
        e["runs"] = runs ?? NSNull()
        if source == "github" || source == "registry" { e["registryName"] = id }
        return e
    }

    /// One catalog page as the server makes it (server/connectorcatalog.ts `catalogPage`): the official MCP Registry's
    /// entries only with a search or when picked, after the others; facets over the search and the two other filters.
    private static func catalogPage(q: String, source: String, kind: String, category: String, cursor: String?) -> Obj {
        func list(_ s: String) -> Set<String> { Set(s.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces).lowercased() }.filter { !$0.isEmpty }) }
        let sources = list(source), kinds = list(kind), categories = list(category)
        let text = q.trimmingCharacters(in: .whitespaces).lowercased()
        func facet(_ e: Obj) -> String { e["source"] as? String ?? "dreamshift" }
        func kindOf(_ e: Obj) -> String { (e["auth"] as? Obj)?["kind"] as? String ?? "none" }
        func found(_ e: Obj) -> Bool {
            text.isEmpty || [e["title"], e["about"], (e["publisher"] as? Obj)?["name"]].compactMap { $0 as? String }.contains { $0.lowercased().contains(text) }
        }
        func shown(_ e: Obj) -> Bool { facet(e) != "registry" || !text.isEmpty || sources.contains("registry") }
        func passes(_ e: Obj, skip: String) -> Bool {
            (skip == "source" || sources.isEmpty || sources.contains(facet(e))) && (skip == "kind" || kinds.isEmpty || kinds.contains(kindOf(e)))
                && (skip == "category" || categories.isEmpty || categories.contains(e["category"] as? String ?? ""))
        }
        let all = catalogEntries.filter { found($0) && passes($0, skip: "") && shown($0) }
        let hits = all.filter { facet($0) != "registry" } + all.filter { facet($0) == "registry" }
        // The source counts name every source (so the official MCP Registry can be picked); the others count what shows.
        func count(_ dim: String, _ value: (Obj) -> String) -> [String: Int] {
            var out: [String: Int] = [:]
            for e in catalogEntries where found(e) && passes(e, skip: dim) && (dim == "source" || shown(e)) {
                out[value(e), default: 0] += 1
            }
            return out
        }
        let first = (cursor ?? "").isEmpty
        return ["total": hits.count, "facets": ["source": count("source", facet), "kind": count("kind", kindOf), "category": count("category") { $0["category"] as? String ?? "other" }],
                "entries": first ? hits : [Obj](), "next": NSNull(), "indexing": false]
    }

    /// Built-in icons of the demo's catalog (copies of web/public/connectors/; Slack is left out: its row shows a letter).
    private static let icons: [String: String] = [
        "linear.svg": ##"<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" fill="none" viewBox="0 0 100 100"><path fill="#5E6AD2" d="M1.225 61.523c-.222-.949.908-1.546 1.597-.857l36.512 36.512c.69.69.092 1.82-.857 1.597-18.425-4.323-32.93-18.827-37.252-37.252ZM.002 46.889a.99.99 0 0 0 .29.76L52.35 99.71c.201.2.478.307.76.29 2.37-.149 4.695-.46 6.963-.927.765-.157 1.03-1.096.478-1.648L2.576 39.448c-.552-.551-1.491-.286-1.648.479a50.067 50.067 0 0 0-.926 6.962ZM4.21 29.705a.988.988 0 0 0 .208 1.1l64.776 64.776c.289.29.726.375 1.1.208a49.908 49.908 0 0 0 5.185-2.684.981.981 0 0 0 .183-1.54L8.436 24.336a.981.981 0 0 0-1.541.183 49.896 49.896 0 0 0-2.684 5.185Zm8.448-11.631a.986.986 0 0 1-.045-1.354C21.78 6.46 35.111 0 49.952 0 77.592 0 100 22.407 100 50.048c0 14.84-6.46 28.172-16.72 37.338a.986.986 0 0 1-1.354-.045L12.659 18.074Z"/></svg>"##,
        "github.svg": ##"<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" fill="none"><path fill="#1b1f23" fill-rule="evenodd" d="M512 0C229.12 0 0 229.12 0 512c0 226.56 146.56 417.92 350.08 485.76 25.6 4.48 35.2-10.88 35.2-24.32 0-12.16-.64-52.48-.64-95.36-128.64 23.68-161.92-31.36-172.16-60.16-5.76-14.72-30.72-60.16-52.48-72.32-17.92-9.6-43.52-33.28-.64-33.92 40.32-.64 69.12 37.12 78.72 52.48 46.08 77.44 119.68 55.68 149.12 42.24 4.48-33.28 17.92-55.68 32.64-68.48-113.92-12.8-232.96-56.96-232.96-252.8 0-55.68 19.84-101.76 52.48-137.6-5.12-12.8-23.04-65.28 5.12-135.68 0 0 42.88-13.44 140.8 52.48 40.96-11.52 84.48-17.28 128-17.28s87.04 5.76 128 17.28c97.92-66.56 140.8-52.48 140.8-52.48 28.16 70.4 10.24 122.88 5.12 135.68 32.64 35.84 52.48 81.28 52.48 137.6 0 196.48-119.68 240-233.6 252.8 18.56 16 34.56 46.72 34.56 94.72 0 68.48-.64 123.52-.64 140.8 0 13.44 9.6 29.44 35.2 24.32C877.44 929.92 1024 737.92 1024 512 1024 229.12 794.88 0 512 0" clip-rule="evenodd"/></svg>"##,
        "sentry.svg": ##"<svg xmlns="http://www.w3.org/2000/svg" width="256" height="227" preserveAspectRatio="xMidYMid" viewBox="0 0 256 227"><path fill="#362D59" d="M148.368 12.403a23.935 23.935 0 0 0-41.003 0L73.64 70.165c52.426 26.174 87.05 78.177 90.975 136.642h-23.679c-3.918-50.113-34.061-94.41-79.238-116.448l-31.213 53.97a81.595 81.595 0 0 1 47.307 62.375h-54.38a3.895 3.895 0 0 1-3.178-5.69l15.069-25.626a55.046 55.046 0 0 0-17.221-9.738L3.167 191.277a23.269 23.269 0 0 0 8.662 31.982 23.884 23.884 0 0 0 11.583 3.075h74.471a99.432 99.432 0 0 0-41.003-88.72l11.84-20.5c35.679 24.504 55.754 66.038 52.79 109.22h63.094c2.99-65.43-29.047-127.512-84.107-162.986l23.935-41.002a3.947 3.947 0 0 1 5.382-1.384c2.716 1.486 103.993 178.208 105.89 180.258a3.895 3.895 0 0 1-3.486 5.792h-24.396c.307 6.526.307 13.035 0 19.528h24.499A23.528 23.528 0 0 0 256 202.91a23.015 23.015 0 0 0-3.178-11.685L148.368 12.403Z"/></svg>"##,
        "notion.svg": ##"<svg xmlns="http://www.w3.org/2000/svg" width="256" height="268" preserveAspectRatio="xMidYMid" viewBox="0 0 256 268"><path fill="#FFF" d="M16.092 11.538 164.09.608c18.179-1.56 22.85-.508 34.28 7.801l47.243 33.282C253.406 47.414 256 48.975 256 55.207v182.527c0 11.439-4.155 18.205-18.696 19.24L65.44 267.378c-10.913.517-16.11-1.043-21.825-8.327L8.826 213.814C2.586 205.487 0 199.254 0 191.97V29.726c0-9.352 4.155-17.153 16.092-18.188Z"/><path d="M164.09.608 16.092 11.538C4.155 12.573 0 20.374 0 29.726v162.245c0 7.284 2.585 13.516 8.826 21.843l34.789 45.237c5.715 7.284 10.912 8.844 21.825 8.327l171.864-10.404c14.532-1.035 18.696-7.801 18.696-19.24V55.207c0-5.911-2.336-7.614-9.21-12.66l-1.185-.856L198.37 8.409C186.94.1 182.27-.952 164.09.608ZM69.327 52.22c-14.033.945-17.216 1.159-25.186-5.323L23.876 30.778c-2.06-2.086-1.026-4.69 4.163-5.207l142.274-10.395c11.947-1.043 18.17 3.12 22.842 6.758l24.401 17.68c1.043.525 3.638 3.637.517 3.637L71.146 52.095l-1.819.125Zm-16.36 183.954V81.222c0-6.767 2.077-9.887 8.3-10.413L230.02 60.93c5.724-.517 8.31 3.12 8.31 9.879v153.917c0 6.767-1.044 12.49-10.387 13.008l-161.487 9.361c-9.343.517-13.489-2.594-13.489-10.921ZM212.377 89.53c1.034 4.681 0 9.362-4.681 9.897l-7.783 1.542v114.404c-6.758 3.637-12.981 5.715-18.18 5.715-8.308 0-10.386-2.604-16.609-10.396l-50.898-80.079v77.476l16.1 3.646s0 9.362-12.989 9.362l-35.814 2.077c-1.043-2.086 0-7.284 3.63-8.318l9.351-2.595V109.823l-12.98-1.052c-1.044-4.68 1.55-11.439 8.826-11.965l38.426-2.585 52.958 81.113v-71.76l-13.498-1.552c-1.043-5.733 3.111-9.896 8.3-10.404l35.84-2.087Z"/></svg>"##,
    ] // i18n-ignore: demo data
    /// The settings lists' shots (`-demoPage`): the connectors, keys, computers and vaults of a person who set them up.
    static var lists: Bool { UserDefaults.standard.string(forKey: "demoPage") != nil }
    /// `-demoSingleUser 1`: the Connectors page of a Dreamshift for one person (no per-person connectors).
    static var singleUser: Bool { UserDefaults.standard.bool(forKey: "demoSingleUser") }

    private static func logins(_ now: Double) -> Obj {
        func iso(_ ago: Double) -> String { ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: (now - ago) / 1000)) }
        var connectors: [Obj] = [["name": "github", "kind": "oauth", "state": "ok", "canLogin": true, "group": "login", "refreshedAt": iso(2 * 3_600_000)],
                                 ["name": "linear", "kind": "oauth", "state": "ok", "canLogin": true, "group": "login", "refreshedAt": iso(26 * 3_600_000)],
                                 ["name": "google-work", "kind": "google", "state": "ok", "canLogin": true, "group": "account", "email": "alice@example.com"]]
        var secrets: [Obj] = []
        var broken: [Obj] = []
        if lists {
            connectors[2]["expiresAt"] = iso(-20 * 86_400_000)
            connectors[2]["level"] = "approval"
            connectors[2]["levels"] = ["free", "approval", "never"]
            connectors += [["name": "stripe", "kind": "mcp", "state": "ok", "canLogin": false, "group": "key", "keys": ["taskdesk/STRIPE_API_KEY"], "level": "free", "levels": ["free", "approval", "never"]],
                           ["name": "sentry", "kind": "mcp", "state": "ok", "canLogin": false, "group": "key", "keys": ["taskdesk/SENTRY_TOKEN"], "level": "never", "levels": ["free", "approval", "never"]],
                           ["name": "notion", "kind": "oauth", "state": "error", "error": "notion: the refresh token was revoked", "canLogin": true, "group": "login", "level": "free"]]
            secrets = [["service": "taskdesk", "name": "STRIPE_API_KEY", "updatedAt": iso(9 * 86_400_000), "check": ["ok": true, "at": iso(3_600_000)]],
                       ["service": "taskdesk", "name": "SENTRY_TOKEN", "level": "approval", "updatedAt": iso(30 * 86_400_000)]]
            broken = [["kind": "connector", "id": "connector:notion", "name": "notion", "reason": "Sign-in broken: the refresh token was revoked"]]
        }
        return ["available": !singleUser, "connectors": connectors, "secrets": secrets, "broken": broken]
    }
    private static func secrets(_ now: Double) -> Obj {
        func row(_ name: String, _ title: String, _ part: String, level: String, used: [Obj], check: Obj?, checkable: Bool = true, missing: Bool = false) -> Obj {
            var r: Obj = ["id": "taskdesk/\(name)", "name": name, "service": "taskdesk", "title": title, "part": part, "level": level, "usedBy": used, "checkable": checkable, "updatedAt": now - 86_400_000]
            if let check { r["check"] = check }
            if missing { r["missing"] = true }
            return r
        }
        return ["secrets": [
            row("OPENAI_API_KEY", "OpenAI", "needs", level: "free", used: [["kind": "provider", "label": "OpenAI model provider", "id": "openai"]], check: ["ok": false, "at": now - 7_200_000, "detail": "401: the key was revoked"]),
            row("STRIPE_API_KEY", "Stripe", "used", level: "free", used: [["kind": "connector", "label": "stripe connector", "id": "stripe"]], check: ["ok": true, "at": now - 3_600_000]),
            row("SENTRY_TOKEN", "Sentry", "used", level: "approval", used: [["kind": "connector", "label": "sentry connector", "id": "sentry"], ["kind": "agent", "label": "Release agent"]], check: nil),
            row("DEPLOY_SSH_KEY", "DEPLOY_SSH_KEY", "agents", level: "never", used: [], check: nil, checkable: false),
        ], "devices": true]
    }
    private static func mac(_ now: Double) -> Obj {
        ["side": "server", "paired": ["name": "alice-mbp", "label": "Alice's MacBook Pro"], "online": true, "host": "alice-mbp", "label": "Alice's MacBook Pro",
         "macs": [["id": "m1", "platform": "mac", "name": "alice-mbp", "label": "Alice's MacBook Pro", "online": true, "primary": true, "since": now - 3 * 3_600_000, "info": ["cpuPct": 23.0]],
                  ["id": "m2", "platform": "windows", "name": "studio-pc", "label": "Studio PC", "online": true, "primary": false, "info": ["cpuPct": 61.0]],
                  ["id": "m3", "platform": "linux", "name": "lab", "label": "Lab workstation", "online": false, "primary": false]]]
    }
    private static func passwords() -> Obj {
        ["available": true, "phone": true,
         "computers": [["publicKey": "k1", "host": "alice-mbp", "label": "Alice's MacBook Pro", "mac": "m1", "online": true, "linked": true, "toShare": 0, "platform": "mac"],
                       ["publicKey": "k2", "host": "studio-pc", "label": "Studio PC", "mac": "m2", "online": true, "linked": true, "toShare": 2, "platform": "windows"],
                       ["publicKey": "k3", "host": "lab", "label": "Lab workstation", "online": false, "linked": false, "toShare": 0, "platform": "linux"]],
         "toSetUp": [Any](), "anyComputer": true,
         "connected": [["slug": "op-work", "name": "Work", "manager": "onepassword", "tier": "free", "items": 48]],
         // The Connect sheets' Step by step (server/pwguides.ts), from web/demo.json.
         "connectGuides": sample?["connectGuides"] ?? [String: Any]()]
    }
    private static func ownVaults() -> [Obj] {
        func item(_ i: Int, _ kind: String) -> Obj { ["id": "\(kind)\(i)", "kind": kind, "title": "\(kind) \(i)", "urls": [String](), "hosts": [String](), "updatedAt": 0, "archived": false, "fields": [String: Any]()] }
        func items(_ l: Int, _ c: Int, _ p: Int, _ n: Int) -> [Obj] {
            var out: [Obj] = []
            for i in 0..<l { out.append(item(i, "login")) }
            for i in 0..<c { out.append(item(i, "card")) }
            for i in 0..<p { out.append(item(i, "passkey")) }
            for i in 0..<n { out.append(item(i, "note")) }
            return out
        }
        let keep: Obj = ["v": 1, "epk": "", "box": "", "kid": ""]
        let personal: Obj = ["slug": "personal", "name": "Personal", "level": "approval", "publicKey": "", "keep": keep, "items": items(24, 2, 3, 5)]
        let shared: Obj = ["slug": "shared", "name": "Shared with agents", "level": "free", "publicKey": "", "keep": keep, "items": items(12, 0, 0, 1), "from": ["vault": "op-work", "sync": true, "at": 0] as Obj]
        let priv: Obj = ["slug": "private", "name": "Private notes", "level": "never", "publicKey": "", "keep": keep, "items": items(0, 0, 0, 9)]
        return [personal, shared, priv]
    }
    private static func encode(_ v: Any) -> Data { (try? JSONSerialization.data(withJSONObject: v)) ?? Data("null".utf8) }
}

/// Answers every request to the demo's host from `Demo` (registered for the app's sessions and URLSession.shared).
final class DemoURLProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == Demo.host }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url else { return }
        var path = url.path
        if let q = url.query { path += "?" + q }
        let code: Int, data: Data
        do {
            data = try Demo.handle(path: path, method: request.httpMethod ?? "GET", body: request.httpBody ?? Self.read(request.httpBodyStream))
            code = 200
        } catch let f as Demo.Failure {
            code = f.code
            data = (try? JSONSerialization.data(withJSONObject: ["error": f.message])) ?? Data()
        } catch {
            code = 500
            data = Data()
        }
        let resp = HTTPURLResponse(url: url, statusCode: code, httpVersion: "HTTP/1.1", headerFields: ["content-type": "application/json"])!
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    private static func read(_ stream: InputStream?) -> Data? {
        guard let stream else { return nil }
        stream.open(); defer { stream.close() }
        var out = Data(), buf = [UInt8](repeating: 0, count: 16_384)
        while stream.hasBytesAvailable { let n = stream.read(&buf, maxLength: buf.count); if n <= 0 { break }; out.append(buf, count: n) }
        return out
    }
}

extension Demo {
    /// Opus's options as the server sends them (web/modeloptions.ts claudeOptions): Reasoning, Fast Mode, Ultracode.
    static let opusOptions: [[String: Any]] = [
        ["id": "effort", "label": "Reasoning", "type": "select", "native": "medium", "promptInjectedValues": ["ultrathink"],  // i18n-ignore: the server's words
         "options": ["low", "medium", "high", "xhigh", "max", "ultrathink"].map { id -> [String: Any] in
             var o: [String: Any] = ["id": id, "label": ["low": "Low", "medium": "Medium", "high": "High", "xhigh": "Extra High", "max": "Max", "ultrathink": "Ultrathink"][id]!]  // i18n-ignore: the server's words
             if id == "medium" { o["isDefault"] = true }
             return o
         }],
        ["id": "fastMode", "label": "Fast Mode", "type": "boolean", "description": "Faster output, uses more of your limits"],  // i18n-ignore: the server's words
        ["id": "ultracode", "label": "Ultracode", "type": "boolean", "description": "Extra high effort plus multi-agent workflows"],  // i18n-ignore: the server's words
    ]
}
