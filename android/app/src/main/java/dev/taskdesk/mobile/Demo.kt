package dev.taskdesk.mobile

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull

private typealias Obj = MutableMap<String, Any?>

/**
 * The demo: "Try the demo" on the pairing screen. A phone listener inside the app with sample tasks, so the app can be
 * tried (and reviewed in the store) without a Dreamshift of one's own. `Api` answers every call of a demo pairing from
 * here; nothing leaves the phone. A reply or a picked next step sets the task to work and, a few seconds later, it
 * comes back with a done card, like an agent would.
 */
object Demo {
    /** A colour as the server takes it. */
    private val COLOR = Regex("#[0-9a-fA-F]{6}")
    const val HOST = "demo.taskdesk.invalid"
    private const val S = "/home/alice/Source/"
    /** How long the demo agent takes to answer a question on a card (tests set 0). */
    internal var answerMs = 2_500L
    /** The demo's task files (`/preview/…`) load from the app itself under this address; nothing goes out. */
    const val PREVIEW_BASE = "https://demo.taskdesk.invalid"

    /** A demo task file's page (the preview), or null for an address the demo does not have. */
    fun previewHtml(url: String): String? = if (!url.startsWith("/preview/demo/")) null else """
        <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Checkout preview</title>
        <style>body{font:16px system-ui,sans-serif;margin:0;background:#f6f5f2;color:#1c1917}main{max-width:420px;margin:32px auto;padding:24px;background:#fff;border-radius:14px;box-shadow:0 1px 4px #0002}
        h1{font-size:22px;margin:0 0 4px}p{color:#645d57}.row{display:flex;justify-content:space-between;padding:10px 0;border-bottom:1px solid #eee}
        button{margin-top:20px;width:100%;padding:14px;border:0;border-radius:10px;background:#635bff;color:#fff;font-size:17px;font-weight:600}</style></head>
        <body><main><h1>Pro plan</h1><p>Billed monthly, cancel any time.</p>
        <div class="row"><span>Pro · 5 seats</span><b>€ 49.00</b></div><div class="row"><span>VAT</span><b>€ 9.31</b></div>
        <div class="row"><span>Total</span><b>€ 58.31</b></div><button>Pay with Stripe</button></main></body></html>
    """.trimIndent()

    private var state: State? = null

    /**
     * Where web/demo.json comes from: the app's assets (the build copies the one file there, app/build.gradle.kts
     * `demoAssets`; [init] points here), else the class path (unit tests have web/ as a test resource folder).
     */
    /** Extra settings-list samples (screenshots, `--ez demoLists true`): off by default so DemoTest sees the shared sample set. */
    @Volatile var lists = false

    private var source: () -> String? = { Demo::class.java.classLoader?.getResourceAsStream("demo.json")?.use { it.bufferedReader().readText() } }
    private var parsed: JsonObject? = null

    /** At app start: read the shared samples from the app's assets. */
    fun init(ctx: android.content.Context) {
        val app = ctx.applicationContext
        synchronized(this) { source = { app.assets.open("demo.json").use { it.bufferedReader().readText() } }; parsed = null }
    }

    /** The shared samples as fresh, changeable maps and lists; a missing or broken file is an empty demo (logged), never a crash. */
    @Suppress("UNCHECKED_CAST")
    private fun sample(): Map<String, Any?> {
        val doc = parsed ?: runCatching { kotlinx.serialization.json.Json.parseToJsonElement(source() ?: error("no demo.json")) as JsonObject }
            .onFailure { runCatching { android.util.Log.w("Demo", "No demo samples: ${it.message}") } }.getOrNull()?.also { parsed = it }
        return (doc?.let { fresh(it) } as? Map<String, Any?>).orEmpty()
    }

    /** demo.json in the person's language, by its own rule (`i18n`; the same as `localize` in web/demo.ts and Demo.swift):
     *  the strings under its `text` keys, in its `lists` arrays, the `name` of each item under its `named` keys and the
     *  `text` keys inside the JSON strings under its `json` keys go through [tr]; ids, times, commands and a tool's JSON
     *  answer stay. */
    @Suppress("UNCHECKED_CAST")
    internal fun localize(d: Map<String, Any?>, say: (String) -> String = { tr(it) }): Map<String, Any?> {
        val rule = d["i18n"] as? Map<String, Any?> ?: return d
        fun keys(k: String) = (rule[k] as? List<*>).orEmpty().filterIsInstance<String>().toSet()
        val text = keys("text"); val lists = keys("lists"); val named = keys("named"); val json = keys("json")
        fun walk(v: Any?, key: String): Any? = when (v) {
            is String -> when {
                key in text -> if (v.startsWith("{")) v else say(v)
                key in json -> runCatching { kotlinx.serialization.json.Json.parseToJsonElement(v) as JsonObject }.getOrNull()?.let { encode(walk(fresh(it), "")) } ?: v
                else -> v
            }
            is List<*> -> v.mapTo(mutableListOf()) { x ->
                when {
                    key in lists && x is String -> say(x)
                    key in named && x is Map<*, *> -> (walk(x, "") as MutableMap<String, Any?>).also { m -> (x["name"] as? String)?.let { m["name"] = say(it) } }
                    else -> walk(x, "")
                }
            }
            is Map<*, *> -> v.entries.associateTo(mutableMapOf<String, Any?>()) { (k, x) -> k.toString() to if (k == "_about" || k == "i18n") x else walk(x, k.toString()) }
            else -> v
        }
        return walk(d, "") as Map<String, Any?>
    }

    private fun fresh(e: JsonElement): Any? = when (e) {
        is JsonObject -> e.entries.associateTo(mutableMapOf<String, Any?>()) { (k, v) -> k to fresh(v) }
        is JsonArray -> e.mapTo(mutableListOf()) { fresh(it) }
        else -> plain(e)
    }

    private class State(now: Long) {
        val tasks = mutableListOf<Obj>()
        val events = mutableMapOf<String, MutableList<Obj>>()
        val todos = mutableListOf<Obj>()
        val issues = mutableListOf<Obj>()
        val issueGroups = mutableListOf<Obj>()
        val issueLabels = mutableListOf<Obj>()
        val removedIssues = mutableMapOf<String, Obj>()
        /** The next number per issue key prefix (the highest key of the samples, then counted up). */
        val issueSeq = mutableMapOf("I" to 0)
        val groups = mutableListOf<Obj>()
        /** The demo person (web/demo.json `person`). */
        var person = "demo"
        var personName = "Alice"
        val me: Obj = mutableMapOf("person" to "demo", "name" to "Alice", "multiplayer" to false, "workingChip" to false, "voice" to false, "incognito" to true, "namesInAppLanguage" to false, "chatSteps" to "fold")
        /** How long a task works after a reply or a picked step, the done card it then comes back with, the Now lines and
         *  the sample answer to an option's "?" (web/demo.json `workMs`, `done`, `workingNow`, `newTaskNow`, `explain`). */
        var workMs = 6_000L
        var done: Map<String, Any?> = emptyMap()
        var workingNow = "Working on it"
        var newTaskNow = "Reading the code"
        var explain: String? = null
        /** The demo Bot's settings (GET /api/bots reads them; the Bot sheet changes them). */
        val bot: Obj = mutableMapOf("name" to "Scout", "face" to "🔭", "job" to "Finds new customers on forums and drafts a short reply for each.", "budget" to 50.0, "level" to 1,
            "company" to "Acme", "unit" to "Growth / Forums", "team" to listOf("td-bob"), "notify" to "manager")
        /** A Bot Bob offers to the demo person (a takeover card in its chat, Take it over in its sheet). */
        val ledger: Obj = mutableMapOf("name" to "Ledger", "face" to "🧾", "job" to "Matches every card payment with its receipt and files both.", "budget" to 20.0, "level" to 1,
            "company" to "Acme", "unit" to "Finance", "team" to listOf("demo"), "notify" to "manager")
        /** The people of the demo's Bots (GET /api/people): the Bot sheet shows its People and Owner rows with them. */
        val people = listOf(mapOf("id" to "demo", "name" to "Alice"), mapOf("id" to "td-bob", "name" to "Bob"), mapOf("id" to "td-carol", "name" to "Carol"))
        val workUntil = mutableMapOf<String, Long>()
        /** Questions on cards the demo agent answers soon (question id → when), as server/cardqa.ts's card_answer. */
        val answerAt = mutableMapOf<String, Long>()
        /** The demo person's projects (GET /api/projects): the list groups its chats under them. */
        val projects = listOf<Obj>(
            mutableMapOf("id" to "p-launch", "name" to "Launch", "cwd" to S + "web-app", "icon" to "star", "color" to "green",
                "instructions" to "We launch v2.4 on the 1st. Keep changes small, write tests first and note every user-facing change for the release notes."),
            mutableMapOf("id" to "p-company", "name" to "Company", "cwd" to S + "admin", "color" to "amber",
                "instructions" to "Company admin: banks, tax and domains. Ask before you pay or sign anything."),
        )
        val taskProjects = mutableMapOf("t3" to "p-launch", "t4" to "p-launch", "t9" to "p-launch", "t10" to "p-launch", "t2" to "p-company", "t12" to "p-company", "t13" to "p-company")
        var bugOffers = true
        /** The account the switcher put first; the Connectors page's one broken key, until it is replaced. */
        var active = "a1"
        var stripeKeyOk = false
        /** Catalog entries connected in the demo (Settings › Connectors › Connect a service). */
        val connected = mutableSetOf<String>()
        val reports = mutableListOf<Obj>()
        // Approvals (Settings › Connectors and the popup): the card payment of "Renew the domain" asks once its chat is opened.
        val grants = mutableListOf<Obj>()
        var n = 100

        init {
            val day0 = now / 86_400_000 * 86_400_000
            fun at9(d: Int) = day0 + d * 86_400_000L + 8 * 3_600_000L
            fun task(id: String, title: String, dir: String, ago: Long, vararg extra: Pair<String, Any?>) =
                tasks.add(mutableMapOf("id" to id, "title" to title, "cwd" to S + dir, "status" to "input", "busy" to false, "pending" to null, "updatedAt" to now - ago, *extra))
            fun user(id: String, text: String): Obj = mutableMapOf("id" to id, "at" to 1, "kind" to "user", "text" to text, "by" to "person", "mode" to "continue")
            fun said(id: String, text: String): Obj = mutableMapOf("id" to id, "at" to 2, "kind" to "assistant", "text" to text)
            fun option(label: String, vararg extra: Pair<String, Any?>): Obj = mutableMapOf("label" to label, *extra)
            // The shared sample tasks, events, to-dos and issues of every app (web/demo.json).
            shareSamples(localize(sample()), now)
            // Android's own samples on top, next to the shared tasks they belong with in the list.
            fun after(id: String, t: Obj) { val i = tasks.indexOfFirst { it["id"] == id }; tasks.add(if (i < 0) tasks.size else i + 1, t) }
            fun own(id: String, title: String, dir: String, ago: Long, vararg extra: Pair<String, Any?>): Obj =
                mutableMapOf("id" to id, "title" to title, "cwd" to S + dir, "status" to "input", "busy" to false, "pending" to null, "updatedAt" to now - ago, *extra)
            after("t1", own("t9", "Weekly signups report", "docs", 5 * 60_000L, "preview" to "Sign in to Analytics in the server browser.", "pending" to "ask", "asking" to true))
            after("t2", own("t13", "Open the business bank account", "admin", 3 * 60_000L, "preview" to "The bank wants a photo of your ID.", "pending" to "ask", "asking" to true))
            task("t11", "Release notes", "docs", 40 * 60_000L, "preview" to "Notes for v2.4 are drafted.", "bot" to mutableMapOf("name" to "Scribe"), "workflow" to mutableMapOf("jobs" to listOf(mutableMapOf("cron" to "0 */6 * * *", "id" to "j2"))))
            task("t10", "Build the release APK", "android", 4 * 60_000L, "status" to "working", "placeWait" to mutableMapOf("since" to now - 4 * 60_000L, "reason" to "the server is busy and your computer is offline"))
            events["t9"] = mutableListOf(
                user("e1", "Pull last week's signups and churn from the analytics dashboard into the weekly report."),
                said("e2", "The dashboard has no API for these numbers, so I'll read them in the server browser. It asks for a sign-in first."),
                mutableMapOf(
                    "id" to "e3", "at" to 4, "kind" to "ask", "question" to "Sign in to Analytics in the server browser?",
                    "context" to "The sign-in page is open. Sign in there once; I'll go on when you're back.",
                    "options" to listOf(option("I'm signed in", "reply" to "Signed in, go on"), option("Skip the dashboard this week")),
                    "browser" to DemoLive.SIGN_IN, "links" to listOf<Any>(), "commands" to listOf<Any>(),
                ),
            )
            events["t13"] = mutableListOf(
                user("m1", "Open a business account at Northbank for the company."),
                said("m2", "The forms are filled in and the company papers are uploaded. The last step is a photo of your ID card, front and back."),
                mutableMapOf(
                    "id" to "m3", "at" to 4, "kind" to "ask", "question" to "Upload a photo of your ID at Northbank?",
                    "context" to "The bank's page is open. Tap Upload and pick the photos from your phone; I'll send the application after.",
                    "options" to listOf(option("Uploaded", "reply" to "Uploaded, go on"), option("Do it tomorrow", "kind" to "remind", "at" to "tomorrow 9:00")),
                    "browser" to DemoLive.IDENTITY, "links" to listOf<Any>(), "commands" to listOf<Any>(),
                ),
            )
            events["t10"] = mutableListOf(user("k1", "Build the release APK and attach it to the draft release."))
            tasks.firstOrNull { it["id"] == "t3" }?.set("previews", listOf(
                mutableMapOf("url" to "/preview/demo/checkout.html", "label" to "Pricing page", "at" to now - 4 * 60_000),
                mutableMapOf("url" to "http://localhost:5173/pricing", "label" to "Pricing dev server", "at" to now - 50 * 60_000),
            ))
            tasks.firstOrNull { it["id"] == "t2" }?.set("doneTodos", listOf(mutableMapOf("i" to 1, "text" to "Sign the VAT form", "at" to now - 600_000)))
            // A Bot with two routines and a work list (the Bot sheet).
            task("b1", "🔭 Scout", "docs", 40 * 60_000L, "preview" to "Two new threads worth a reply.", "owner" to "demo", "bot" to mutableMapOf("name" to "Scout", "team" to listOf("td-bob")),
                "workflow" to mutableMapOf("jobs" to listOf(
                    mutableMapOf("cron" to "0 9 * * 1-5", "id" to "bj1", "title" to "Morning scan", "about" to "Reads the forums and drafts replies", "nextRunAt" to at9(1) + 3_600_000L, "last" to mutableMapOf("at" to now - 40 * 60_000, "end" to "report", "text" to "2 new threads")),
                    mutableMapOf("cron" to "0 17 * * 5", "id" to "bj2", "title" to "Weekly summary", "about" to "Sums up the week's leads", "paused" to now - 86_400_000.0),
                )),
                "work" to listOf(
                    mutableMapOf("id" to "w1", "title" to "Reply to the pricing thread", "status" to "progress", "createdAt" to now - 3_600_000, "updatedAt" to now - 600_000),
                    mutableMapOf("id" to "w2", "title" to "List the top 10 forums", "status" to "backlog", "createdAt" to now - 7_200_000, "updatedAt" to now - 7_200_000),
                    mutableMapOf("id" to "w3", "title" to "Draft the intro post", "status" to "done", "createdAt" to now - 86_400_000, "updatedAt" to now - 80_000_000, "doneAt" to now - 80_000_000),
                ))
            events["b1"] = mutableListOf(said("bw1", "Two new threads worth a reply. Drafts are in the work list."))
            // A Bot Bob hands over to the demo person: the takeover card is only theirs (Cards.proposalShown).
            task("b2", "🧾 Ledger", "admin", 6 * 60_000L, "preview" to "Take over 🧾 Ledger?", "pending" to "ask", "asking" to true, "owner" to "td-bob",
                "ownerOffer" to mutableMapOf("to" to "demo", "from" to "td-bob", "at" to now - 6 * 60_000),
                "bot" to mutableMapOf("name" to "Ledger", "team" to listOf("demo")))
            events["b2"] = mutableListOf(
                said("lw1", "Matched 14 card payments with their receipts this week. Two receipts are still missing; I asked the shops."),
                mutableMapOf("id" to "lw3", "at" to 4, "kind" to "ask", "question" to "Take over 🧾 Ledger?",
                    "context" to "Bob hands this Bot over to you. It then runs as you, with your accounts and logins; its cards, approvals and to-dos come to you, and Bob leaves it.",
                    "proposal" to mutableMapOf("kind" to "takeover", "to" to "demo", "from" to "td-bob"),
                    "options" to listOf(option("Take it over", "reply" to "takeover-yes"), option("No", "reply" to "takeover-no")),
                    "links" to listOf<Any>(), "commands" to listOf<Any>()),
            )
        }
        /** The samples every app shares (web/demo.json, read by [sample]): relative times as its `_about` says. */
        @Suppress("UNCHECKED_CAST")
        private fun shareSamples(d: Map<String, Any?>, now: Long) {
            fun objs(k: String, from: Map<String, Any?> = d) = (from[k] as? List<*>).orEmpty().filterIsInstance<MutableMap<String, Any?>>()
            fun num(v: Any?) = (v as? Number)?.toLong()
            val dir = d["dir"] as? String ?: S
            val day0 = now / 86_400_000 * 86_400_000
            val today = java.time.LocalDate.now()
            (d["person"] as? Map<String, Any?>)?.let { p -> (p["id"] as? String)?.let { person = it }; (p["name"] as? String)?.let { personName = it } }
            me["person"] = person; me["name"] = personName
            num(d["workMs"])?.let { workMs = it }
            (d["done"] as? Map<String, Any?>)?.let { done = it }
            (d["workingNow"] as? String)?.let { workingNow = it }
            (d["newTaskNow"] as? String)?.let { newTaskNow = it }
            explain = d["explain"] as? String
            /** `dueInDays` (+ `dueTime`) as the local date (and time) the apps read. */
            fun due(o: Obj) { num(o.remove("dueInDays"))?.let { n -> o["due"] = today.plusDays(n).toString() + ((o["dueTime"] as? String)?.let { "T$it" } ?: "") }; o.remove("dueTime") }
            fun ago(o: Obj, vararg into: String) { num(o.remove("ago"))?.let { a -> for (k in into) o[k] = now - a } }
            fun doneAgo(o: Obj) { num(o.remove("doneAgo"))?.let { o["doneAt"] = now - it } }
            for (t in objs("tasks")) {
                val o: Obj = mutableMapOf("id" to t["id"], "title" to t["title"], "cwd" to dir + (t.remove("folder") ?: ""), "status" to "input", "busy" to false, "pending" to null)
                ago(t, "updatedAt")
                num(t.remove("remindInDays"))?.let { o["remindAt"] = day0 + it * 86_400_000L + 8 * 3_600_000L }
                num(t.remove("pinnedAgo"))?.let { o["pins"] = mutableMapOf("" to now - it) }
                o.putAll(t)
                tasks.add(o)
            }
            (d["events"] as? Map<String, Any?>)?.forEach { (id, list) -> events[id] = (list as? List<*>).orEmpty().filterIsInstance<Obj>().toMutableList() }
            (d["working"] as? Map<String, Any?>)?.forEach { (id, ms) -> num(ms)?.let { workUntil[id] = now + it } }
            groups.addAll(objs("todoGroups"))
            for (t in objs("todos")) { ago(t, "at"); due(t); doneAgo(t); todos.add(t) }
            issueGroups.addAll(objs("issueGroups"))
            issueLabels.addAll(objs("issueLabels"))
            for ((i, x) in objs("issues").withIndex()) {
                ago(x, "at", "updatedAt"); due(x); doneAgo(x)
                x.putAll(mapOf("creator" to person, "order" to i.toDouble(), "done" to (x["status"] == "done")))
                issues.add(x)
                val key = x["key"] as? String ?: continue
                val n = key.substringAfterLast('-').toIntOrNull() ?: continue
                val prefix = key.substringBeforeLast('-')
                if (n > (issueSeq[prefix] ?: 0)) issueSeq[prefix] = n
            }
        }
    }

    /** The card payment of "Renew the domain", asked once when its chat is first read (as login_fill/card_fill would). */
    private fun askToPay(s: State, now: Long) {
        if (s.grants.isNotEmpty()) return
        val shown = mapOf("v" to 2, "kind" to "logins-release", "id" to "demo-pay", "rev" to 1, "person" to "demo", "task" to "Renew the domain",
            "reason" to "Renew example.com for one year", "minutes" to 0, "sites" to listOf("registrar.example"), "vaults" to mapOf("private" to mapOf("name" to "Private")),
            "items" to listOf(mapOf("vault" to "private", "id" to "card1", "title" to "Company Visa", "host" to "registrar.example", "last4" to "4242")),
            "card" to mapOf("amount" to "$12.00", "submit" to true))
        s.grants.add(mutableMapOf("id" to "demo-pay", "taskId" to "t12", "taskTitle" to "Renew the domain", "reason" to "Renew example.com for one year",
            "sites" to listOf("registrar.example"), "items" to listOf(mapOf("vault" to "private", "id" to "card1", "title" to "Company Visa", "host" to "registrar.example")),
            "vaults" to listOf("private"), "minutes" to 0, "state" to "pending", "rev" to 1, "kind" to "card", "amount" to "$12.00", "submit" to true,
            "signText" to encode(shown).toString(), "requestedAt" to now))
    }

    /** Start the demo again from its sample tasks (each time it is opened). */
    fun reset() { synchronized(this) { state = State(System.currentTimeMillis()) } }

    /** One call of the phone listener, answered here: the JSON text the server would send. */
    /** Settings › Sessions: the person's own switches (the demo keeps them with the person). */
    private fun personal(s: State): Map<String, Any?> = mapOf(
        "smartOrder" to (s.me["smartOrder"] ?: false), "bots" to (s.me["bots"] ?: true), "onlyMine" to (s.me["onlyMine"] ?: false),
        "sameTask" to (s.me["sameTask"] ?: false), "quietFyi" to (s.me["quietFyi"] ?: true), "fullContext" to (s.me["fullContext"] ?: false),
        "defaultFolder" to s.me["defaultFolder"],
        // Optional features (PersonalPrefs.developer): the demo shows the Developer parts (folders, places, the model).
        "features" to (s.me["features"] ?: emptyMap<String, Boolean>()), "gitSeen" to true,
    )

    /** Settings › Voice: languages, dictionary and snippets of the demo person. */
    private fun speechPrefs(s: State): Map<String, Any?> = mapOf(
        "languages" to (s.me["speech.languages"] ?: emptyList<String>()), "words" to (s.me["speech.words"] ?: emptyList<Any>()), "snippets" to (s.me["speech.snippets"] ?: emptyList<Any>()),
    )

    fun handle(path: String, method: String, body: String?): String = synchronized(this) {
        val s = state ?: State(System.currentTimeMillis()).also { state = it }
        val now = System.currentTimeMillis()
        finishWork(s, now)
        answerQuestions(s, now)
        val url = path.substringBefore('?')
        val p = url.split('/').filter { it.isNotEmpty() }
        if (method == "GET") {
            return when {
                url == "/api/tasks" && "project=" in path -> path.substringAfter("project=").substringBefore('&').let { want -> encode(s.tasks.filter { s.taskProjects[it["id"]] == want }) }
                url == "/api/tasks" && "archived=none" in path -> encode(s.tasks.filter { it["status"] != "archived" })
                url == "/api/tasks" -> encode(s.tasks)
                url == "/api/projects" -> encode(mapOf("sort" to "folders", "projects" to s.projects, "taskProjects" to s.taskProjects))
                url == "/api/tasks/archive" -> encode(mapOf("tasks" to s.tasks.filter { it["status"] == "archived" }, "next" to null))
                p.size == 3 && p[1] == "tasks" -> encode(s.tasks.firstOrNull { it["id"] == p[2] }
                    ?: throw dev.taskdesk.mobile.api.ApiException(404, tr("No such chat")))
                url == "/api/me" -> encode(s.me)
                url == "/api/models" -> encode(listOf(model("claude", "opus", "Opus 5.6") + ("isDefault" to true) + ("options" to OPUS_OPTIONS), model("claude", "sonnet", "Sonnet 5.6")))
                url == "/api/todos" -> encode(mapOf("todos" to s.todos, "groups" to s.groups))
                url == "/api/issues" -> encode(mapOf("issues" to s.issues, "groups" to s.issueGroups, "labels" to s.issueLabels, "people" to listOf(mapOf("id" to s.person, "name" to s.personName)), "me" to s.person))
                url == "/api/bots" -> encode(listOf(mapOf(
                    "id" to "t11", "title" to "Release notes", "spent" to 12.4, "budget" to 50, "budgetState" to "ok", "shipped" to 3,
                    "nextWake" to now + 5 * 3_600_000L, "working" to false,
                    "bot" to mapOf("name" to "Scribe", "face" to "📝", "job" to "Writes the release notes for every merge", "budget" to 50, "level" to 2,
                        "metric" to mapOf("text" to "4 notes this week", "at" to now)),
                ),
                mapOf("id" to "b1", "title" to s.tasks.first { it["id"] == "b1" }["title"], "bot" to s.bot, "spent" to 12.4, "budget" to s.bot["budget"],
                    "budgetState" to "ok", "shipped" to 3, "lastWake" to now - 40 * 60_000, "nextWake" to now + 3_600_000, "aiCost" to 4.2),
                ) + listOfNotNull(s.tasks.firstOrNull { it["id"] == "b2" && it["bot"] != null }?.let { t ->
                    mapOf("id" to "b2", "title" to t["title"], "bot" to s.ledger, "spent" to 3.0, "budget" to s.ledger["budget"], "budgetState" to "ok", "shipped" to 14,
                        "lastWake" to now - 6 * 60_000, "nextWake" to now + 5 * 3_600_000, "needsYou" to (t["ownerOffer"] != null))
                }))
                // The server browser: a profile, so the Chats screen's globe shows; the live view itself is DemoLive.
                url == "/api/browser" -> encode(mapOf("enabled" to true, "profiles" to listOf(mapOf("name" to "demo", "state" to "running"))))
                url == "/api/bug-reports" -> encode(mapOf("sending" to false, "offers" to s.bugOffers, "reports" to s.reports, "repo" to "dreamshiftdev/dreamshift", "github" to null))
                url == "/api/accounts" -> encode(listOf(
                    mapOf("id" to "a1", "email" to "alice@example.com", "plan" to "Max", "active" to (s.active == "a1"), "rank" to 0, "checkedAt" to now - 4 * 60_000, "tasks" to listOf(mapOf("id" to "t1", "title" to "Demo")),
                        "usage" to mapOf("fiveHour" to mapOf("pct" to 42, "resetsAt" to now + 2 * 3_600_000), "sevenDay" to mapOf("pct" to 71, "resetsAt" to now + 3 * 86_400_000))),
                    mapOf("id" to "a2", "email" to "team@example.com", "plan" to "Max", "active" to (s.active == "a2"), "rank" to 1,
                        "usage" to mapOf("fiveHour" to mapOf("pct" to 8, "resetsAt" to now + 4 * 3_600_000), "sevenDay" to mapOf("pct" to 23, "resetsAt" to now + 5 * 86_400_000))),
                ))
                url == "/api/people" -> encode(s.people)
                url == "/api/logins" -> logins(s, now)
                url == "/api/connectors/prompt" -> encode(mapOf("prompt" to "Connect " + (DEMO_CATALOG.firstOrNull { it["id"] == java.net.URLDecoder.decode(path.substringAfter("id=", "").substringBefore('&'), "UTF-8") }?.get("title") ?: "it") + " as a connector for all my agents."))
                url == "/api/connectors/catalog" -> catalogDemo(s, path)
                url == "/api/logins/redirect" -> encode(mapOf("redirect" to "https://dreamshift.example.com/api/logins/callback")) // i18n-ignore: demo data
                url == "/api/logins/summary" -> encode(mapOf("broken" to if (s.stripeKeyOk) 0 else 1))
                url == "/api/providers" -> encode(mapOf("providers" to listOf(mapOf("id" to "claude", "kind" to "claude", "name" to "Claude", "ready" to true, "status" to "ok"))))
                url == "/api/settings/personal" -> encode(personal(s))
                url == "/api/speech/prefs" -> encode(mapOf("prefs" to speechPrefs(s), "appLanguage" to (s.me["language"] ?: "en")))
                url == "/api/settings/favorites" -> encode(mapOf("favorites" to (s.me["favorites"] ?: emptyList<Any>())))
                url == "/api/usage" -> usage(now)
                url == "/api/folders" -> encode(listOf("api", "web-app", "admin", "infra", "docs").mapIndexed { i, d -> mapOf("path" to S + d, "recent" to (i < 2)) })
                url == "/api/places" -> encode(listOf(mapOf("id" to "auto", "name" to "Auto", "default" to true), mapOf("id" to "mac", "name" to "This server", "default" to false, "tasks" to 3, "status" to mapOf("ok" to true, "memAvailableMb" to 41000, "memTotalMb" to 64000)), mapOf("id" to "laptop", "name" to "Your computer", "mac" to true, "default" to false, "tasks" to 1, "status" to mapOf("ok" to true, "memAvailableMb" to 9000, "memTotalMb" to 16000)), mapOf("id" to "build", "name" to "Build server", "ssh" to "ci@build.example.com", "default" to false, "tasks" to 0, "status" to mapOf("ok" to true, "memAvailableMb" to 30000, "memTotalMb" to 32000)), mapOf("id" to "old", "name" to "Old box", "ssh" to "me@old.example.com", "default" to false, "tasks" to 0, "status" to mapOf("ok" to false, "error" to "Not reachable"))))
                url == "/api/mesh" -> encode(mapOf("on" to true, "devices" to listOf(mapOf("id" to "1", "name" to "work-laptop", "ip" to "100.64.0.2", "online" to true), mapOf("id" to "2", "name" to "phone", "kind" to "phone", "ip" to "100.64.0.3", "online" to false, "lastSeen" to "2026-12-01T09:00:00Z"))))
                p.size == 4 && p[1] == "tasks" && p[3] == "events" -> { if (p[2] == "t12") askToPay(s, now); encode(s.events[p[2]] ?: emptyList<Any>()) }
                url == "/api/vault" -> encode(mapOf("logins" to mapOf("person" to "demo", "minutes" to 120,
                    "vaults" to if (lists) listOf(mapOf("slug" to "op-work", "name" to "Work", "tier" to "free", "items" to 48, "manager" to "onepassword")) else emptyList<Any>(),
                    "grants" to s.grants)))
                url == "/api/secrets" && lists -> secretsDemo(now)
                url == "/api/mac" && lists -> macDemo(now)
                url == "/api/passwords" && lists -> passwordsDemo()
                url == "/api/vault/passwords" && lists -> encode(mapOf("person" to "demo", "vaults" to ownVaultsDemo()))
                else -> throw dev.taskdesk.mobile.api.ApiException(404, tr("Not in the demo"))
            }
        }
        val b = parse(body)
        when {
            url == "/api/push" || url == "/api/push/remove" -> return OK
            // An approval decided in the demo: nothing is paid, the task says so.
            p.getOrNull(1) == "vault" && p.getOrNull(2) == "logins" && p.size == 5 -> {
                val g = s.grants.firstOrNull { it["id"] == p[3] } ?: throw dev.taskdesk.mobile.api.ApiException(404, tr("Gone"))
                val ok = p[4] == "approve"
                g["state"] = if (ok) "active" else "denied"
                s.events["t12"]?.add(mutableMapOf("id" to "r${++s.n}", "at" to 6, "kind" to "assistant", "text" to
                    if (ok) "Paid $12.00. example.com now runs until next December. (In the demo nothing is paid.)" else "Not paid. The domain expires on Friday."))
                s.tasks.firstOrNull { it["id"] == "t12" }?.let { it["pending"] = "done"; it["asking"] = false; it["preview"] = if (ok) "Paid $12.00, renewed for a year." else "Not paid."; it["updatedAt"] = now }
                return encode(mapOf("grant" to g))
            }
            url == "/api/settings/working-chip" -> { s.me["workingChip"] = b["on"] == true; return encode(mapOf("on" to s.me["workingChip"])) }
            url == "/api/settings/voice" -> return encode(mapOf("on" to false))
            url == "/api/settings/chat-steps" -> { val m = b["mode"] as? String; s.me["chatSteps"] = m ?: "fold"; s.me["chatStepsSet"] = m; return encode(mapOf("mode" to m, "effective" to s.me["chatSteps"])) }
            url == "/api/settings/personal" -> { b.forEach { (k, v) -> s.me[k] = v }; return encode(personal(s)) }
            url == "/api/speech/prefs" -> { b.forEach { (k, v) -> s.me["speech." + k] = v }; return encode(mapOf("prefs" to speechPrefs(s))) }
            url == "/api/settings/favorites" -> { s.me["favorites"] = b["favorites"] ?: emptyList<Any>(); return encode(mapOf("favorites" to s.me["favorites"])) }
            url == "/api/settings/name" -> { s.me["name"] = (b["name"] as? String)?.trim()?.takeIf { it.isNotEmpty() } ?: s.me["name"]; return encode(mapOf("name" to s.me["name"])) }
            url == "/api/settings/names-in-app-language" -> { s.me["namesInAppLanguage"] = b["on"] == true; return encode(mapOf("on" to s.me["namesInAppLanguage"])) }
            url == "/api/settings/brand-revealed" -> { s.me["brandRevealed"] = b["revealed"] == true; return encode(mapOf("brandRevealed" to s.me["brandRevealed"])) }
            url == "/api/settings/language" -> { s.me["language"] = I18n.langOf(b["language"] as? String).code; return encode(mapOf("language" to s.me["language"])) }
            // Accounts and connectors: the switch and a key change work here; a sign-in page needs a real Dreamshift.
            url == "/api/accounts/switch" -> { s.active = if (b["account"] == "a2") "a2" else "a1"; return OK }
            url.startsWith("/api/accounts/") && url.endsWith("/relogin") -> return OK
            url == "/api/logins/login" -> throw dev.taskdesk.mobile.api.ApiException(400, tr("Signing in again needs a real Dreamshift, not the demo."))
            // Connect from the catalog: a key or a value it needs comes back as missing (the form marks it), else it is
            // connected at once (no sign-in page in the demo).
            url == "/api/connectors/connect" -> {
                val id = b["id"] as? String ?: throw dev.taskdesk.mobile.api.ApiException(400, "Which connector? `id` is missing.") // i18n-ignore: the server's English
                val e = DEMO_CATALOG.firstOrNull { it["id"] == id }
                @Suppress("UNCHECKED_CAST") val keys = ((e?.get("auth") as? Map<String, Any?>)?.get("keys") as? List<Map<String, Any?>>).orEmpty().map { it["name"] as String }
                @Suppress("UNCHECKED_CAST") val vars = (e?.get("vars") as? List<Map<String, Any?>>).orEmpty().filter { it["required"] == true }.map { it["name"] as String }
                @Suppress("UNCHECKED_CAST") val gotKeys = (b["keys"] as? Map<String, Any?>).orEmpty().filterValues { (it as? String).orEmpty().isNotBlank() }.keys
                @Suppress("UNCHECKED_CAST") val gotVars = (b["vars"] as? Map<String, Any?>).orEmpty().filterValues { (it as? String).orEmpty().isNotBlank() }.keys
                val missing = mapOf("keys" to keys.filter { it !in gotKeys }, "vars" to vars.filter { it !in gotVars })
                val name = (e?.get("name") as? String) ?: id.substringAfterLast('/').substringAfter("://").substringBefore('/').substringBefore('.')
                if (missing.values.any { it.isNotEmpty() }) {
                    val err = "$name needs ${missing.values.flatten().joinToString(", ")}." // i18n-ignore: the server's English
                    throw dev.taskdesk.mobile.api.ApiException(400, err, body = encode(mapOf("error" to err, "missing" to missing)))
                }
                s.connected += id
                return encode(mapOf("name" to name, "next" to "done"))
            }
            url == "/api/logins/secret" -> {
                if (b["name"] == "STRIPE_API_KEY") s.stripeKeyOk = true
                return logins(s, now).dropLast(1) + ",\"result\":{\"ok\":true}}"
            }
            // Bug reports: nothing leaves the demo; a sent one shows in the list as kept.
            url == "/api/settings/bug-offers" -> { s.bugOffers = b["on"] == true; return encode(mapOf("on" to s.bugOffers)) }
            url == "/api/bug-reports/preview" -> {
                val text = b["text"] as? String ?: ""
                val title = text.lineSequence().firstOrNull { it.isNotBlank() }?.trim() ?: "Bug" // i18n-ignore: demo data
                val issueUrl = "https://github.com/dreamshiftdev/dreamshift/issues/new?title=" + java.net.URLEncoder.encode(title, "UTF-8").replace("+", "%20")
                return encode(mapOf("report" to (b - "screenshot" + mapOf("schema" to "taskdesk.bug-report/1")), "sending" to false, "issue" to mapOf("title" to title, "body" to text, "url" to issueUrl)))
            }
            // Take it to GitHub: a new task as on a real Dreamshift (the demo's agent posts nothing).
            url == "/api/bug-reports/github" -> {
                val text = (b["text"] as? String).orEmpty()
                val t = githubTask(s, now, text)
                s.reports.add(0, mutableMapOf("id" to "demo-${++s.n}", "at" to now, "kind" to (b["kind"] ?: "bug"), "source" to "manual", "status" to "github", "text" to text.take(140), "githubTask" to t))
                return encode(mapOf("ok" to true, "task" to t))
            }
            url == "/api/bug-reports" -> {
                val id = "demo-${++s.n}"
                s.reports.add(0, mutableMapOf("id" to id, "at" to now, "kind" to (b["kind"] ?: "bug"), "source" to "manual", "status" to "kept", "text" to (b["text"] as? String).orEmpty().take(140)))
                return encode(mapOf("id" to id, "status" to "kept", "error" to null))
            }
            url.startsWith("/api/upload") -> return encode(mapOf("path" to "/home/alice/.taskdesk/uploads/" + (path.substringAfter("name=", "file")), "name" to "file", "size" to 0))
            url.startsWith("/api/voice") || url.startsWith("/api/dictate") -> throw dev.taskdesk.mobile.api.ApiException(400, tr("Voice is off in the demo."))
            p.getOrNull(1) == "todos" && p.getOrNull(2) == "groups" -> {
                if (method == "DELETE") { s.groups.removeAll { it["id"] == p.getOrNull(3) }; s.todos.filter { it["group"] == p.getOrNull(3) }.forEach { it["group"] = null }; return OK }
                val g: Obj = mutableMapOf("id" to "g${++s.n}", "name" to IssueRules.cleanName(b["name"] as? String, 40).orEmpty(), "color" to "#9f7aea") // i18n-ignore
                s.groups.add(g)
                return encode(g)
            }
            p.getOrNull(1) == "todos" -> {
                val id = p.getOrNull(2)
                when {
                    method == "DELETE" -> s.todos.removeAll { it["id"] == id }
                    id == null -> s.todos.add((mutableMapOf<String, Any?>("id" to "o${++s.n}", "at" to now) + b).toMutableMap())
                    else -> s.todos.firstOrNull { it["id"] == id }?.putAll(b)
                }
                return OK
            }
            url == "/api/issues" -> {
                val g = s.issueGroups.firstOrNull { it["id"] == b["group"] }
                val prefix = (g?.get("key") as? String) ?: "I"
                val key = "$prefix-${(s.issueSeq[prefix] ?: 0) + 1}".also { s.issueSeq[prefix] = (s.issueSeq[prefix] ?: 0) + 1 }
                val i: Obj = mutableMapOf("id" to "i-$key", "key" to key, "text" to (b["title"] ?: b["text"] ?: ""), "notes" to b["notes"],
                    "status" to (b["status"] ?: "backlog"), "priority" to (b["priority"] ?: 0), "assignee" to b["assignee"], "labels" to (b["labels"] ?: emptyList<String>()),
                    "group" to g?.get("id"), "creator" to s.person, "order" to -(s.issues.size.toDouble()), "at" to now, "updatedAt" to now)
                s.issues.add(0, i)
                return encode(i)
            }
            url == "/api/issues/labels" -> {
                val n = IssueRules.cleanName(b["name"] as? String, 30) ?: throw dev.taskdesk.mobile.api.ApiException(400, tr("A label needs a name."))
                // The server's rule (server/issues.ts setLabel): a rename onto a label there already merges into that one,
                // with its own spelling, and a to-do keeps it once.
                fun same(a: Any?, c: Any?) = (a as? String).equals(c as? String, true)
                val was = (b["was"] as? String)?.let { w -> s.issueLabels.firstOrNull { same(it["name"], w) } }
                var l = s.issueLabels.firstOrNull { same(it["name"], n) } ?: was
                if (was != null && was["name"] != n) {
                    val old = was["name"]
                    val next = if (l != null && l !== was) l["name"] as String else n
                    for (i in s.issues) {
                        val labels = (i["labels"] as? List<*>).orEmpty()
                        if (labels.any { same(it, old) }) i["labels"] = labels.map { if (same(it, old) || same(it, next)) next else it }.distinct()
                    }
                    if (l === was) was["name"] = n else s.issueLabels.remove(was)
                }
                if (l == null) l = mutableMapOf<String, Any?>("name" to n, "color" to IssueRules.nextColor(s.issueLabels.mapNotNull { it["color"] as? String })).also { s.issueLabels.add(it) }
                (b["color"] as? String)?.takeIf { COLOR.matches(it) }?.let { l["color"] = it.lowercase() }
                return encode(l)
            }
            url.startsWith("/api/issues/labels/") && method == "DELETE" -> {
                val name = java.net.URLDecoder.decode(p.getOrNull(3).orEmpty(), "UTF-8")
                s.issueLabels.removeAll { (it["name"] as? String).equals(name, true) }
                for (i in s.issues) i["labels"] = (i["labels"] as? List<*>).orEmpty().filterNot { (it as? String).equals(name, true) }
                return OK
            }
            url == "/api/issues/groups" -> {
                val n = IssueRules.cleanName(b["name"] as? String, 40) ?: throw dev.taskdesk.mobile.api.ApiException(400, tr("A group needs a name."))
                s.issueGroups.firstOrNull { (it["name"] as? String).equals(n, true) }?.let { return encode(it) }
                // The server's rule (server/issues.ts addGroupTo): a typed key when it is free and valid, else one from the name.
                val taken = s.issueGroups.mapNotNull { it["key"] as? String }
                val typed = (b["key"] as? String)?.uppercase().orEmpty()
                val key = if (IssueRules.isGroupKey(typed) && typed !in taken) typed else IssueRules.groupKeyFor(n, taken)
                val color = (b["color"] as? String)?.takeIf { COLOR.matches(it) }?.lowercase() ?: IssueRules.nextColor(s.issueGroups.mapNotNull { it["color"] as? String })
                val g: Obj = mutableMapOf("id" to "ig${++s.n}", "name" to n, "color" to color, "key" to key, "owner" to s.person, "shared" to (b["shared"] != false)) // i18n-ignore
                s.issueGroups.add(g)
                return encode(g)
            }
            url.startsWith("/api/issues/groups/") && method == "POST" -> {
                val g = s.issueGroups.firstOrNull { it["id"] == p.getOrNull(3) } ?: throw dev.taskdesk.mobile.api.ApiException(404, tr("Not in the demo"))
                // The server's answers (server/issues.ts updateGroup), also when it refuses.
                fun refuse(why: String): Nothing = throw dev.taskdesk.mobile.api.ApiException(400, why)
                if ("name" in b) {
                    val n = IssueRules.cleanName(b["name"] as? String, 40) ?: refuse(tr("A group needs a name."))
                    if (s.issueGroups.any { it !== g && (it["name"] as? String).equals(n, true) }) refuse(tr("There is a group \"{name}\" already.", "name" to n))
                    g["name"] = n
                }
                (b["color"] as? String)?.takeIf { COLOR.matches(it) }?.let { g["color"] = it.lowercase() }
                (b["shared"] as? Boolean)?.let { g["shared"] = it }
                (b["key"] as? String)?.trim()?.uppercase()?.takeIf { it != g["key"] }?.let { k ->
                    if (!IssueRules.isGroupKey(k)) refuse(tr("A key is 1 to 6 capital letters or digits, starting with a letter (e.g. TD)."))
                    if (s.issueGroups.any { it !== g && it["key"] == k } || s.issues.any { it["group"] != g["id"] && (it["key"] as? String).orEmpty().startsWith("$k-") }) refuse(tr("The key {key} is taken.", "key" to k))
                    s.issues.filter { it["group"] == g["id"] }.forEach { i ->
                        (i["key"] as? String)?.substringAfterLast('-')?.let { num -> i["key"] = "$k-$num" }
                    }
                    g["key"] = k
                }
                return encode(g)
            }
            url.startsWith("/api/issues/groups/") && method == "DELETE" -> {
                s.issueGroups.removeAll { it["id"] == p.getOrNull(3) }
                s.issues.filter { it["group"] == p.getOrNull(3) }.forEach { it["group"] = null }
                return OK
            }
            url == "/api/issues/restore" -> {
                val id = ((b["issue"] as? Map<*, *>)?.get("id") ?: b["id"]) as? String
                val i = id?.let { s.removedIssues.remove(it) } ?: throw dev.taskdesk.mobile.api.ApiException(404, tr("No such issue."))
                if (s.issueGroups.none { it["id"] == i["group"] }) i["group"] = null
                i["updatedAt"] = now
                s.issues.add(i)
                return encode(i)
            }
            url.startsWith("/api/issues/") && method == "DELETE" -> {
                val id = url.removePrefix("/api/issues/")
                val i = s.issues.firstOrNull { it["id"] == id || it["key"] == id } ?: throw dev.taskdesk.mobile.api.ApiException(404, tr("No such issue."))
                s.issues.remove(i)
                s.removedIssues[i["id"] as String] = i
                return OK
            }
            p.getOrNull(1) == "issues" && p.size == 3 -> {
                val i = s.issues.firstOrNull { it["id"] == p[2] || it["key"] == p[2] } ?: throw dev.taskdesk.mobile.api.ApiException(404, tr("No such issue."))
                for ((k, v) in b) when (k) {
                    "title" -> i["text"] = v
                    "status" -> { i["status"] = v; i["done"] = v == "done"; if (v == "done" || v == "canceled") i["doneAt"] = now }
                    "notes", "priority", "assignee", "group", "labels", "due", "remind" -> i[k] = v
                }
                i["updatedAt"] = now
                return encode(i)
            }
            url == "/api/tasks" -> {
                val prompt = (b["prompt"] as? String).orEmpty().ifBlank { "New chat" } // i18n-ignore: demo data, English like the demo's other tasks
                // The app picks the id (it opens the task at once); the same id again is the same task.
                (b["id"] as? String)?.let { want -> s.tasks.firstOrNull { it["id"] == want }?.let { return encode(it) } }
                val cwd = (b["cwd"] as? String)?.takeIf { it.isNotBlank() && it != "auto" } ?: s.projects.firstOrNull { it["id"] == b["projectId"] }?.get("cwd") as? String ?: (S + "api")
                val t: Obj = mutableMapOf("id" to ((b["id"] as? String) ?: "t${++s.n}"), "title" to prompt.lineSequence().first().take(48), "cwd" to cwd, "incognito" to (b["incognito"] == true),
                    "status" to "working", "busy" to true, "pending" to null, "updatedAt" to now, "now" to mutableMapOf("text" to s.newTaskNow))
                s.tasks.add(0, t)
                (b["projectId"] as? String)?.takeIf { want -> s.projects.any { it["id"] == want } }?.let { s.taskProjects[t["id"] as String] = it }
                s.events[t["id"] as String] = mutableListOf(mutableMapOf("id" to "u${s.n}", "at" to now, "kind" to "user", "text" to prompt, "by" to "person", "mode" to "continue"))
                s.workUntil[t["id"] as String] = now + s.workMs
                return encode(t)
            }
        }
        val t = s.tasks.firstOrNull { it["id"] == p.getOrNull(2) } ?: throw dev.taskdesk.mobile.api.ApiException(404, tr("No such chat"))
        val id = t["id"] as String
        val list = s.events.getOrPut(id) { mutableListOf() }
        fun work() { t.putAll(mapOf("busy" to true, "status" to "working", "pending" to null, "asking" to false, "remindAt" to null, "now" to mutableMapOf("text" to s.workingNow))); s.workUntil[id] = now + s.workMs }
        fun lastDone() = list.lastOrNull { it["kind"] == "done" }
        when (p.getOrNull(3)) {
            // Read or unread for the demo person (server `seen`): only the mark changes, not the task's news time; a newer
            // updatedAt would make the open chat unread again and the app mark it read in an endless loop.
            "seen" -> {
                @Suppress("UNCHECKED_CAST") val seen = (t["seen"] as? Map<String, Any?>)?.toMutableMap() ?: mutableMapOf()
                seen[s.me["person"] as String] = if (b["unread"] == true) -1.0 else now.toDouble()
                t["seen"] = seen
                return OK
            }
            "reply" -> {
                // An offer card's "Fix it on GitHub": the card is answered and a new task takes it to GitHub.
                if (b["text"] == "bug-github") {
                    (b["askId"] as? String)?.let { a -> list.firstOrNull { it["id"] == a }?.set("answered", true) }
                    return encode(mapOf("ok" to true, "newTaskId" to githubTask(s, now, "")))
                }
                (b["askId"] as? String)?.let { a -> list.firstOrNull { it["id"] == a }?.set("answered", true) }
                // A takeover card's buttons (server answerProposal): the Bot changes hands or stays, no agent turn.
                if (b["text"] == "takeover-yes" || b["text"] == "takeover-no") {
                    val no = b["text"] == "takeover-no"
                    if (!no) { t["owner"] = "demo"; s.ledger["team"] = listOf("td-bob") }
                    t["ownerOffer"] = null; t["pending"] = null; t["asking"] = false; t["updatedAt"] = now
                    return OK
                }
                val text = (b["text"] as? String).orEmpty()
                // While the agent works, a message waits until it is read (Send now / Cancel under it).
                val queued = t["busy"] == true && b["mode"] != "wait"
                list.add(mutableMapOf("id" to "u${++s.n}", "at" to now, "kind" to "user", "text" to text, "by" to "person", "mode" to (b["mode"] ?: "continue"), "queued" to (if (queued) true else null)))
                if (b["mode"] != "wait" && !queued) work()
            }
            "next" -> {
                val d = lastDone() ?: return OK
                @Suppress("UNCHECKED_CAST") val steps = d["nextSteps"] as List<Obj>
                val picked = (b["indices"] as? List<*>)?.mapNotNull { (it as? Number)?.toInt() } ?: listOfNotNull((b["index"] as? Number)?.toInt())
                d["chosen"] = picked.firstOrNull(); if (picked.size > 1) d["chosenMany"] = picked
                val labels = picked.mapNotNull { steps.getOrNull(it)?.get("label") as? String }
                list.add(mutableMapOf("id" to "u${++s.n}", "at" to now, "kind" to "user", "by" to "person", "mode" to "continue",
                    "text" to if (labels.size > 1) "Do all of these:\n" + labels.mapIndexed { i, l -> "${i + 1}. $l" }.joinToString("\n") else labels.firstOrNull().orEmpty()))
                work()
            }
            "todo" -> {
                @Suppress("UNCHECKED_CAST") val todos = lastDone()?.get("todos") as? List<Obj>
                val i = (b["index"] as? Number)?.toInt() ?: -1
                todos?.getOrNull(i)?.set("done", b["done"] == true)
                // The task's open and done lists, as the server keeps them (now.ts).
                @Suppress("UNCHECKED_CAST") val open = (t["openTodos"] as? List<Obj>).orEmpty()
                @Suppress("UNCHECKED_CAST") val done = (t["doneTodos"] as? List<Obj>).orEmpty()
                val row = (open + done).firstOrNull { (it["i"] as? Number)?.toInt() == i }
                if (row != null) {
                    t["openTodos"] = open.filter { it !== row } + if (b["done"] == true) emptyList() else listOf(row)
                    t["doneTodos"] = done.filter { it !== row } + if (b["done"] == true) listOf(row.also { it["at"] = now }) else emptyList()
                }
            }
            "bot" -> {
                val info = if (id == "b2") s.ledger else s.bot
                if (b["off"] == true) { t["bot"] = null; t["title"] = (t["title"] as String).substringAfter(' ') }
                else for (k in listOf("name", "face", "job", "budget", "level", "company", "unit", "team", "manager", "notify")) if (k in b) info[k] = b[k]
                @Suppress("UNCHECKED_CAST") (t["bot"] as? MutableMap<String, Any?>)?.let { it["name"] = info["name"]; it["team"] = info["team"]; it["manager"] = info["manager"]; it["notify"] = info["notify"] }
                // Hand it over (an offer; the owner again takes it back), as server handover.ts.
                (b["owner"] as? String)?.let { o -> t["ownerOffer"] = if (o == t["owner"]) null else mutableMapOf("to" to o, "from" to t["owner"], "at" to now) }
            }
            "take-bot" -> {
                // The offer to the demo person: theirs now, or it stays with Bob; the card closes either way.
                if (b["no"] != true) { t["owner"] = "demo"; s.ledger["team"] = listOf("td-bob") }
                t["ownerOffer"] = null; t["pending"] = null; t["asking"] = false
                list.filter { it["kind"] == "ask" && it["answered"] != true }.forEach { it["closed"] = if (b["no"] == true) "Said no" else "Taken over" }
            }
            "pause-job", "resume-job", "run-job" -> {
                @Suppress("UNCHECKED_CAST") val jobs = ((t["workflow"] as? Map<String, Any?>)?.get("jobs") as? List<Obj>).orEmpty()
                val j = jobs.firstOrNull { it["id"] == b["jobId"] }
                when (p[3]) {
                    "pause-job" -> j?.set("paused", now.toDouble())
                    "resume-job" -> j?.set("paused", null)
                    else -> work()
                }
            }
            // Scheduled › Delete: the schedule goes, the chat stays.
            "unschedule" -> {
                @Suppress("UNCHECKED_CAST") val wf = t["workflow"] as? MutableMap<String, Any?>
                @Suppress("UNCHECKED_CAST") val jobs = (wf?.get("jobs") as? List<Obj>).orEmpty()
                wf?.set("jobs", jobs.filter { it["id"] != b["jobId"] })
            }
            // "?" on an option, a next step or a stack card (server/cardqaflow.ts askOnCard): the question goes onto the
            // card, nothing is picked, and the demo agent answers into the card a moment later (answerQuestions).
            "explain", "stack-ask" -> {
                val stack = p[3] == "stack-ask"
                val ev = list.firstOrNull { it["id"] == (if (stack) b["stack"] else b["cardId"]) } ?: return OK
                @Suppress("UNCHECKED_CAST") val holder: Obj = if (stack) ((ev["cards"] as? List<Obj>)?.firstOrNull { it["id"] == b["card"] } ?: return OK) else ev
                val i = (b["index"] as? Number)?.toInt()
                @Suppress("UNCHECKED_CAST") val items = (if (ev["kind"] == "done") ev["nextSteps"] else holder["options"]) as? List<Obj>
                val label = i?.let { items?.getOrNull(it)?.get("label") as? String }
                val q = (b["text"] as? String)?.trim().orEmpty().ifEmpty { if (label != null) "Explain \"$label\" before I decide." else "Explain this card before I decide." }
                val qid = "q-${++s.n}"
                @Suppress("UNCHECKED_CAST") val qa = (holder["qa"] as? List<Obj>).orEmpty()
                holder["qa"] = qa + mutableMapOf<String, Any?>("id" to qid, "q" to q, "option" to i, "by" to "demo", "at" to now.toDouble())
                s.answerAt[qid] = now + answerMs
            }
            "archive" -> t.putAll(mapOf("status" to "archived", "pending" to null, "busy" to false, "archivedAt" to now))
            "unarchive" -> t.putAll(mapOf("status" to "input", "pending" to "done", "archivedAt" to null))
            "remind" -> t["remindAt"] = (b["until"] as? Number)?.toLong() ?: (now + 86_400_000)
            "unremind" -> t["remindAt"] = null
            "rename" -> t["title"] = b["title"]
            "priority" -> t["priority"] = if (b["on"] == true) mutableMapOf("at" to now, "until" to (b["minutes"] as? Number)?.let { now + it.toLong() * 60_000 }) else null
            "pin" -> {
                // Single-user keys: the demo person is "".
                @Suppress("UNCHECKED_CAST") val pins = (t["pins"] as? Map<String, Any?>)?.toMutableMap() ?: mutableMapOf()
                if (b["on"] == true) { if (pins[""] == null) pins[""] = now } else pins.remove("")
                t["pins"] = pins
            }
            "model" -> { t["provider"] = b["provider"]; t["model"] = b["model"] }
            "traits" -> t["traits"] = (b["traits"] as? Map<*, *>)?.takeIf { it.isNotEmpty() }
            "stop" -> { t.putAll(mapOf("busy" to false, "status" to "input", "pending" to "stopped", "now" to null)); s.workUntil.remove(id) }
            "resume" -> work()
            "start-now" -> { t["placeWait"] = null; work() }
            "card-command" -> {}
            "send-now" -> { list.firstOrNull { it["id"] == b["eventId"] }?.remove("queued"); work() }
            "cancel-queued" -> list.removeAll { it["id"] == b["eventId"] }
            "place" -> t["place"] = b["place"]
            "compact" -> list.add(mutableMapOf("id" to "c${++s.n}", "at" to now, "kind" to "assistant", "text" to "The chat was compacted. I keep the summary and go on from there."))
        }
        t["updatedAt"] = now
        return OK
    }

    /** The task "Take it to GitHub" starts; its id. */
    private fun githubTask(s: State, now: Long, text: String): String {
        val id = "t${++s.n}"
        val prompt = "Prepare a public GitHub issue with steps to reproduce the bug." + if (text.isBlank()) "" else "\n\n$text"
        s.tasks.add(0, mutableMapOf("id" to id, "title" to "Bug report on GitHub", "cwd" to S + "taskdesk", "status" to "working", "busy" to true,
            "pending" to null, "updatedAt" to now, "now" to mutableMapOf("text" to "Searching for the same issue")))
        s.events[id] = mutableListOf(mutableMapOf("id" to "u${++s.n}", "at" to now, "kind" to "user", "text" to prompt, "by" to "person", "mode" to "continue"))
        s.workUntil[id] = now + s.workMs
        return id
    }

    /** Questions on cards whose time came get the demo agent's answer inside the card. */
    private fun answerQuestions(s: State, now: Long) {
        if (s.answerAt.values.none { it <= now }) return
        @Suppress("UNCHECKED_CAST")
        fun holders(e: Obj): List<Obj> = listOf(e) + ((e["cards"] as? List<Obj>).orEmpty())
        for ((tid, list) in s.events) for (e in list) for (h in holders(e)) {
            @Suppress("UNCHECKED_CAST") val qa = h["qa"] as? List<Obj> ?: continue
            if (qa.none { (s.answerAt[it["id"]] ?: Long.MAX_VALUE) <= now }) continue
            h["qa"] = qa.map { q ->
                val due = s.answerAt[q["id"]]
                if (due == null || due > now) q else {
                    s.answerAt.remove(q["id"])
                    // An option's "?": the shared sample answer (web/demo.json `explain`); a question of one's own: Android's card answer.
                    val option = (q["option"] as? Number)?.toInt()
                    val a = s.explain?.takeIf { option != null }?.replace("{n}", "${option!! + 1}")
                        ?: "In the demo nothing runs, so this is a sample answer. On your own Dreamshift the agent answers your question right here in the card, with a screenshot when that shows it better, and the card stays open until you decide." // i18n-ignore: demo data, English like the shared samples
                    q.toMutableMap().apply { put("a", a); put("aAt", now.toDouble()) }
                }
            }
            s.tasks.firstOrNull { it["id"] == tid }?.set("updatedAt", now)
        }
    }

    /** A task whose demo work is over comes back with a done card, as an agent would. */
    private fun finishWork(s: State, now: Long) {
        for ((id, until) in s.workUntil.toMap()) {
            if (until > now) continue
            s.workUntil.remove(id)
            val t = s.tasks.firstOrNull { it["id"] == id } ?: continue
            if (t["busy"] != true) continue
            // The shared done card (web/demo.json `done`); the bug report's task offers no next steps.
            @Suppress("UNCHECKED_CAST") val steps = (s.done["nextSteps"] as? List<Map<String, Any?>>).orEmpty()
            s.events.getOrPut(id) { mutableListOf() }.add(mutableMapOf(
                "id" to "r${++s.n}", "at" to now, "kind" to "done", "summary" to (s.done["summary"] ?: ""),
                "links" to listOf<Any>(), "todos" to mutableListOf<Obj>(),
                "nextSteps" to if (t["title"] == "Bug report on GitHub") emptyList<Obj>() else steps.map { it.toMutableMap() },
            ))
            t.putAll(mapOf("busy" to false, "status" to "input", "pending" to "done", "now" to null, "preview" to (s.done["preview"] ?: "Done."), "updatedAt" to now)) // i18n-ignore: demo data
        }
    }

    /** Settings › AI cost in the demo: a week of sample numbers (three people, a Claude account on Max, a little
     *  OpenRouter pay per use and a local model). */
    private fun usage(now: Long): String {
        val days = (7 downTo 0).map { i -> java.time.LocalDate.now(java.time.ZoneOffset.UTC).minusDays(i.toLong()).toString() }
        val perUse = listOf(0.2, 0.6, 0.0, 0.9, 0.4, 0.8, 0.3, 0.2)
        // The work per day at API prices: it moves with what was done (the plan's fee would be flat).
        val claude = listOf(31.0, 44.5, 27.2, 52.8, 38.1, 61.4, 22.9, 18.1)
        fun share(id: String, label: String, cost: Double) = mapOf("id" to id, "label" to label, "cost" to cost, "share" to cost / 299.4)
        // Who worked when: each day's work split over the three people, their tokens about 45K per dollar at API prices.
        val split = mapOf("alex" to listOf(0.6, 0.5, 0.0, 0.55, 0.6, 0.5, 0.7, 0.5), "sam" to listOf(0.4, 0.3, 0.6, 0.3, 0.25, 0.35, 0.0, 0.5), "robin" to listOf(0.0, 0.2, 0.4, 0.15, 0.15, 0.15, 0.3, 0.0))
        fun work(id: String, i: Int) = (claude[i] + perUse[i]) * (split[id]?.get(i) ?: 0.0)
        fun person(id: String, label: String, cost: Double) = share(id, label, cost) + ("tokens" to days.indices.sumOf { work(id, it) * 45_000 })
        return encode(mapOf(
            "from" to now - 7 * 86_400_000L, "to" to now, "days" to 7, "scope" to "all",
            "total" to mapOf("cost" to 278.0, "paid" to 50.0, "perUse" to 3.4, "subscriptions" to 46.6, "calls" to 3120, "tokens" to 0),
            "fees" to listOf(mapOf("id" to "a1", "vendor" to "claude", "label" to "Claude subscription", "plan" to "max_20x", "planName" to "Max 20x", "source" to "api", "monthly" to 200.0, "inPeriod" to 46.6)),
            "feesEditable" to true,
            "plans" to mapOf("claude" to mapOf("list" to listOf<Any>(), "fetched" to now, "error" to null, "source" to "claude.com/pricing")),
            "providers" to listOf(
                mapOf("kind" to "claude", "label" to "Claude", "paidAs" to "subscription", "cost" to 46.6, "perUse" to 0.0, "subscriptions" to 46.6, "share" to 0.932, "calls" to 2900, "value" to 270.0),
                mapOf("kind" to "openrouter", "label" to "OpenRouter", "paidAs" to "perUse", "cost" to 3.4, "perUse" to 3.4, "subscriptions" to 0.0, "share" to 0.068, "calls" to 180, "value" to 3.4),
                mapOf("kind" to "ollama", "label" to "Ollama", "paidAs" to "local", "cost" to 0.0, "perUse" to 0.0, "subscriptions" to 0.0, "share" to 0.0, "calls" to 40, "value" to 0.0),
            ),
            "perDay" to days.mapIndexed { i, d ->
                val ids = split.keys.filter { work(it, i) > 0 }
                mapOf("day" to d, "cost" to claude[i] + perUse[i], "byProvider" to mapOf("claude" to claude[i], "openrouter" to perUse[i]),
                    "byPerson" to ids.associateWith { work(it, i) }, "tokensByPerson" to ids.associateWith { work(it, i) * 45_000 })
            },
            "perPerson" to listOf(person("alex", "Alex", 160.0), person("sam", "Sam", 95.4), person("robin", "Robin", 44.0)),
            "perTask" to listOf(share("demo:1", "Fix the login redirect", 120.0), share("demo:2", "Nightly dependency check", 70.0), share("demo:3", "Weekly report for Alex", 50.0),
                share("demo:4", "Release notes 0.4", 30.0), share("demo:5", "Translate the onboarding", 20.0), share("demo:6", "Research vector stores", 9.4)),
            "work" to 299.4,
            "otherAgents" to listOf<Any>(),
        ))
    }

    private const val OK = "{\"ok\":true}"

    /** Settings › Connectors › Connect a service in the demo (server/routes/connectorcatalog.ts's demo entries, in the
     *  server's popularity order): built-in,
     *  team, GitHub's MCP Registry and official MCP Registry entries, so every group, label and form shows. Example names only. */
    private fun demoEntry(id: String, title: String, about: String, publisher: String, domain: String?, category: String, kind: String, source: String, stars: Int?,
                          tools: Int? = null, keys: List<Map<String, Any?>> = emptyList(), vars: List<Map<String, Any?>> = emptyList(), icon: String? = null, accounts: Boolean = false, note: String? = null): Map<String, Any?> = buildMap {
        put("id", id); put("name", id.substringAfterLast('/')); put("title", title); put("about", about)
        put("publisher", buildMap { put("name", publisher); domain?.let { put("domain", it) } }); put("icon", icon); put("category", category)
        put("source", source); stars?.let { put("stars", it) }; put("auth", mapOf("kind" to kind, "keys" to keys)); put("vars", vars); put("accounts", accounts); put("tools", tools)
        note?.let { put("note", it) }
        // Where it runs: a remote address, else (an entry of a registry) the package run on this side.
        put("runs", domain?.let { mapOf("where" to "remote", "host" to "mcp.$it") } ?: mapOf("where" to "local", "package" to "npm @${publisher.lowercase()}/${id.substringAfterLast('/')}-mcp@1.0.0")) // i18n-ignore: demo data
    }
    private fun demoKey(name: String, label: String, help: String) = mapOf("name" to name, "label" to label, "help" to help, "url" to "https://example.com/settings/keys")
    private val DEMO_CATALOG = listOf( // i18n-ignore: demo data
        demoEntry("linear", "Linear", "Issues, projects and cycles", "Linear", "linear.app", "tasks", "oauth", "dreamshift", null, tools = 23, icon = "/connectors/linear.svg"), // i18n-ignore: demo data
        demoEntry("notion", "Notion", "Pages and databases", "Notion", "notion.so", "work", "oauth", "dreamshift", null, tools = 14, icon = "/connectors/notion.svg"), // i18n-ignore: demo data
        demoEntry("github", "GitHub", "Repositories, issues and pull requests", "GitHub", "github.com", "code", "account", "dreamshift", null, tools = 40, icon = "/connectors/github.svg"), // i18n-ignore: demo data
        demoEntry("slack", "Slack", "Channels and messages", "Slack", "slack.com", "work", "oauth", "dreamshift", null, tools = 12, icon = "/connectors/slack.svg", accounts = true), // i18n-ignore: demo data
        demoEntry("stripe", "Stripe", "Payments, customers and invoices", "Stripe", "stripe.com", "money", "key", "dreamshift", null, tools = 25, icon = "/connectors/stripe.svg", // i18n-ignore: demo data
            keys = listOf(demoKey("STRIPE_API_KEY", "Secret key", "Stripe › Developers › API keys; a restricted key is enough"))), // i18n-ignore: demo data
        demoEntry("sentry", "Sentry", "Errors and performance", "Sentry", "sentry.io", "code", "oauth", "dreamshift", null, tools = 18, icon = "/connectors/sentry.svg"), // i18n-ignore: demo data
        demoEntry("crm", "Example CRM", "The team’s customer records", "Example Inc.", "example.com", "sales", "key", "team", null, tools = 6, // i18n-ignore: demo data
            keys = listOf(demoKey("CRM_API_KEY", "API key", "Example CRM › Settings › API"))), // i18n-ignore: demo data
        demoEntry("com.example.weather/weather", "Weather", "Forecasts for any place", "Example Weather", "weather.example.com", "data", "none", "github", 2400, tools = 3), // i18n-ignore: demo data
        demoEntry("com.example.maps/maps", "Maps", "Places and routes", "Example Maps", "maps.example.com", "data", "key", "github", 870, tools = 7, // i18n-ignore: demo data
            keys = listOf(demoKey("MAPS_KEY", "API key", "Example Maps › Account › Keys")), vars = listOf(mapOf("name" to "REGION", "label" to "Region", "help" to "eu or us", "required" to true, "default" to "eu"))), // i18n-ignore: demo data
        demoEntry("io.github.someone/notes", "Notes relay", "Notes from many apps", "someone", null, "work", "oauth", "registry", null, tools = 9), // i18n-ignore: demo data
        demoEntry("io.example.relay/mail", "Mail relay", "Mail from several providers through one server", "Example Relay", "relay.example.net", "work", "oauth", "registry", null, tools = 11), // i18n-ignore: demo data
    )

    /** GET /api/connectors/catalog in the demo: the server's filters, facets and order on DEMO_CATALOG. */
    private fun catalogDemo(s: State, path: String): String {
        fun param(k: String) = path.substringAfter("?", "").split('&').firstOrNull { it.startsWith("$k=") }?.substringAfter('=')?.let { java.net.URLDecoder.decode(it, "UTF-8") }.orEmpty()
        fun set(k: String) = param(k).split(',').map { it.trim() }.filter { it.isNotEmpty() }.toSet()
        val q = param("q").trim().lowercase()
        val sources = set("source"); val kinds = set("kind"); val cats = set("category")
        fun facetOf(e: Map<String, Any?>) = e["source"] as String
        @Suppress("UNCHECKED_CAST") fun kindOf(e: Map<String, Any?>) = (e["auth"] as Map<String, Any?>)["kind"] as String
        @Suppress("UNCHECKED_CAST") fun connected(e: Map<String, Any?>): List<String> = when {
            e["id"] in s.connected -> listOf(e["name"] as String)
            e["id"] in listOf("linear", "github", "stripe") -> listOf(e["id"] as String)
            else -> emptyList()
        }
        @Suppress("UNCHECKED_CAST") fun hit(e: Map<String, Any?>) = q.isEmpty() || listOf(e["title"], e["about"], (e["publisher"] as Map<String, Any?>)["name"], e["id"]).any { (it as? String)?.lowercase()?.contains(q) == true }
        fun inSource(e: Map<String, Any?>) = if (sources.isEmpty()) q.isNotEmpty() || facetOf(e) != "registry" else facetOf(e) in sources
        fun inKind(e: Map<String, Any?>) = kinds.isEmpty() || kindOf(e) in kinds
        fun inCat(e: Map<String, Any?>) = cats.isEmpty() || e["category"] in cats
        // The list is in the server's popularity order already: connected first, registry-only last.
        fun tier(e: Map<String, Any?>) = when { connected(e).isNotEmpty() -> 0; facetOf(e) == "registry" -> 6; else -> 1 }
        val all = DEMO_CATALOG.map { it + ("connected" to connected(it)) }
        val rows = all.filter { hit(it) && inSource(it) && inKind(it) && inCat(it) }.sortedBy { tier(it) }
        val facets = mapOf(
            "source" to all.filter { hit(it) && inKind(it) && inCat(it) }.groupingBy { facetOf(it) }.eachCount(),
            "kind" to all.filter { hit(it) && inSource(it) && inCat(it) }.groupingBy { kindOf(it) }.eachCount(),
            "category" to all.filter { hit(it) && inSource(it) && inKind(it) }.groupingBy { it["category"] as String }.eachCount(),
        )
        return encode(mapOf("total" to rows.size, "facets" to facets, "entries" to rows, "next" to null, "indexing" to false))
    }
    private fun logins(s: State, now: Long): String {
        fun iso(ago: Long) = java.time.Instant.ofEpochMilli(now - ago).toString()
        val stripe = mapOf("service" to "taskdesk", "name" to "STRIPE_API_KEY", "updatedAt" to iso(40 * 86_400_000L),
            "check" to mapOf("ok" to s.stripeKeyOk, "at" to iso(if (s.stripeKeyOk) 0 else 3_600_000L), "detail" to if (s.stripeKeyOk) null else "401 expired key"))
        val connectors = if (!lists) listOf(
            mapOf("name" to "github", "kind" to "oauth", "state" to "ok", "canLogin" to true, "group" to "login", "refreshedAt" to iso(2 * 3_600_000L)),
            mapOf("name" to "linear", "kind" to "oauth", "state" to "ok", "canLogin" to true, "group" to "login", "refreshedAt" to iso(26 * 3_600_000L)),
            mapOf("name" to "stripe", "kind" to "key", "state" to "ok", "canLogin" to false, "group" to "key", "keys" to listOf("taskdesk/STRIPE_API_KEY")),
            mapOf("name" to "google-work", "kind" to "google", "state" to "ok", "canLogin" to true, "group" to "account", "email" to "alice@example.com"),
            mapOf("name" to "playwright", "kind" to "local", "state" to "ok", "canLogin" to false, "group" to "server"),
        ) else listOf(
            mapOf("name" to "google-work", "kind" to "google", "state" to "ok", "canLogin" to true, "group" to "login", "email" to "alice@example.com", "refreshedAt" to iso(2 * 3_600_000L), "level" to "free", "levels" to listOf("free", "approval", "never")),
            mapOf("name" to "stripe", "kind" to "key", "state" to "ok", "canLogin" to false, "group" to "key", "keys" to listOf("taskdesk/STRIPE_API_KEY"), "level" to "approval", "sealed" to true, "levels" to listOf("free", "approval", "never")),
            mapOf("name" to "github", "kind" to "oauth", "state" to "ok", "canLogin" to true, "group" to "login", "refreshedAt" to iso(2 * 3_600_000L), "level" to "free", "levels" to listOf("free", "approval", "never")),
            mapOf("name" to "sentry", "kind" to "mcp", "state" to "ok", "canLogin" to false, "group" to "key", "keys" to listOf("taskdesk/SENTRY_TOKEN"), "level" to "never", "levels" to listOf("free", "approval", "never")),
            mapOf("name" to "notion", "kind" to "oauth", "state" to "error", "error" to "notion: the refresh token was revoked", "canLogin" to true, "group" to "login", "level" to "free"),
        )
        val secrets = if (!lists) listOf(stripe, mapOf("service" to "taskdesk", "name" to "CLOUDFLARE_API_TOKEN", "updatedAt" to iso(9 * 86_400_000L),
            "check" to mapOf("ok" to true, "at" to iso(5 * 3_600_000L))))
        else listOf(
            mapOf("service" to "taskdesk", "name" to "STRIPE_API_KEY", "updatedAt" to iso(9 * 86_400_000L), "check" to mapOf("ok" to true, "at" to iso(3_600_000L))),
            mapOf("service" to "taskdesk", "name" to "SENTRY_TOKEN", "level" to "approval", "updatedAt" to iso(30 * 86_400_000L)),
        )
        val broken = if (!lists) (if (s.stripeKeyOk) emptyList<Any>() else listOf(mapOf("kind" to "secret", "id" to "secret:taskdesk/STRIPE_API_KEY", "name" to "STRIPE_API_KEY", "reason" to "The key check failed: 401 expired key")))
        else listOf(mapOf("kind" to "connector", "id" to "connector:notion", "name" to "notion", "reason" to "Sign-in broken: the refresh token was revoked"))
        return encode(mapOf(
            "available" to true,
            "connectors" to connectors,
            "secrets" to secrets,
            "broken" to broken,
        ))
    }

    private fun secretsDemo(now: Long): String {
        fun row(name: String, title: String, part: String, level: String, used: List<Map<String, Any?>>, check: Map<String, Any?>?, checkable: Boolean = true) = buildMap<String, Any?> {
            put("name", name); put("service", "taskdesk"); put("title", title); put("part", part); put("level", level)
            put("usedBy", used); put("checkable", checkable); put("updatedAt", now - 86_400_000L)
            if (check != null) put("check", check)
        }
        return encode(mapOf("secrets" to listOf(
            row("OPENAI_API_KEY", "OpenAI", "needs", "free", listOf(mapOf("kind" to "provider", "label" to "OpenAI model provider", "id" to "openai")),
                mapOf("ok" to false, "at" to (now - 7_200_000L), "detail" to "401: the key was revoked")),
            row("STRIPE_API_KEY", "Stripe", "used", "free", listOf(mapOf("kind" to "connector", "label" to "stripe connector", "id" to "stripe")),
                mapOf("ok" to true, "at" to (now - 3_600_000L))),
            row("SENTRY_TOKEN", "Sentry", "used", "approval", listOf(mapOf("kind" to "connector", "label" to "sentry connector", "id" to "sentry"), mapOf("kind" to "agent", "label" to "Release agent")), null),
            row("DEPLOY_SSH_KEY", "DEPLOY_SSH_KEY", "agents", "never", emptyList(), null, checkable = false),
        ), "devices" to true))
    }

    private fun macDemo(now: Long): String = encode(mapOf(
        "side" to "server",
        "paired" to mapOf("name" to "alice-mbp", "label" to "Alice's MacBook Pro"),
        "online" to true, "host" to "alice-mbp", "label" to "Alice's MacBook Pro",
        "macs" to listOf(
            mapOf("id" to "m1", "platform" to "mac", "name" to "alice-mbp", "label" to "Alice's MacBook Pro", "online" to true, "primary" to true, "since" to (now - 3 * 3_600_000L).toDouble(), "info" to mapOf("cpuPct" to 23.0)),
            mapOf("id" to "m2", "platform" to "windows", "name" to "studio-pc", "label" to "Studio PC", "online" to true, "primary" to false, "info" to mapOf("cpuPct" to 61.0)),
            mapOf("id" to "m3", "platform" to "linux", "name" to "lab", "label" to "Lab workstation", "online" to false, "primary" to false),
        ),
    ))

    private fun passwordsDemo(): String = encode(mapOf(
        "available" to true, "phone" to true,
        "computers" to listOf(
            mapOf("publicKey" to "k1", "host" to "alice-mbp", "label" to "Alice's MacBook Pro", "mac" to "m1", "online" to true, "linked" to true, "toShare" to 0, "platform" to "mac"),
            mapOf("publicKey" to "k2", "host" to "studio-pc", "label" to "Studio PC", "mac" to "m2", "online" to true, "linked" to true, "toShare" to 2, "platform" to "windows"),
            mapOf("publicKey" to "k3", "host" to "lab", "label" to "Lab workstation", "online" to false, "linked" to false, "toShare" to 0, "platform" to "linux"),
        ),
        "toSetUp" to emptyList<Any>(), "anyComputer" to true,
        "connected" to listOf(mapOf("slug" to "op-work", "name" to "Work", "manager" to "onepassword", "tier" to "free", "items" to 48)),
        // The Connect dialogs' Step by step (server/pwguides.ts), from web/demo.json.
        "connectGuides" to sample()["connectGuides"],
    ))

    private fun ownVaultsDemo(): List<Map<String, Any?>> {
        fun item(i: Int, kind: String) = mapOf("id" to "$kind$i", "kind" to kind, "title" to "$kind $i", "urls" to emptyList<String>(), "hosts" to emptyList<String>(), "updatedAt" to 0, "archived" to false, "fields" to emptyMap<String, Any>())
        fun items(l: Int, c: Int, n: Int) = (0 until l).map { item(it, "login") } + (0 until c).map { item(it, "card") } + (0 until n).map { item(it, "note") }
        val keep = mapOf("v" to 1, "epk" to "", "box" to "", "kid" to "")
        return listOf(
            mapOf("slug" to "personal", "name" to "Personal", "level" to "approval", "publicKey" to "", "keep" to keep, "items" to items(24, 2, 5)),
            mapOf("slug" to "shared", "name" to "Shared with agents", "level" to "free", "publicKey" to "", "keep" to keep, "items" to items(12, 0, 1), "from" to mapOf("vault" to "op-work", "sync" to true, "at" to 0)),
            mapOf("slug" to "private", "name" to "Private notes", "level" to "never", "publicKey" to "", "keep" to keep, "items" to items(0, 0, 9)),
        )
    }
    private fun model(provider: String, id: String, label: String) = mapOf("provider" to provider, "id" to id, "label" to label)

    private fun parse(body: String?): Map<String, Any?> {
        if (body.isNullOrBlank()) return emptyMap()
        val e = runCatching { kotlinx.serialization.json.Json.parseToJsonElement(body) }.getOrNull() as? JsonObject ?: return emptyMap()
        return e.mapValues { plain(it.value) }
    }

    private fun plain(e: JsonElement): Any? = when (e) {
        is JsonNull -> null
        is JsonPrimitive -> if (e.isString) e.contentOrNull else e.booleanOrNull ?: e.longOrNull ?: e.doubleOrNull
        is JsonArray -> e.map { plain(it) }
        is JsonObject -> e.mapValues { plain(it.value) }
    }

    private fun encode(v: Any?): String = json(v).toString()
    private fun json(v: Any?): JsonElement = when (v) {
        null -> JsonNull
        is String -> JsonPrimitive(v)
        is Number -> JsonPrimitive(v)
        is Boolean -> JsonPrimitive(v)
        is Map<*, *> -> JsonObject(v.entries.associate { (k, x) -> k.toString() to json(x) })
        is List<*> -> JsonArray(v.map { json(it) })
        else -> JsonPrimitive(v.toString())
    }
}

/** Opus's options as the server sends them (web/modeloptions.ts claudeOptions): Reasoning, Fast Mode, Ultracode. */
private val OPUS_OPTIONS = listOf(
    mapOf("id" to "effort", "label" to "Reasoning", "type" to "select", "native" to "medium", "promptInjectedValues" to listOf("ultrathink"), // i18n-ignore: the server's words
        "options" to listOf("low" to "Low", "medium" to "Medium", "high" to "High", "xhigh" to "Extra High", "max" to "Max", "ultrathink" to "Ultrathink") // i18n-ignore: the server's words
            .map { (id, label) -> mapOf("id" to id, "label" to label) + (if (id == "medium") mapOf("isDefault" to true) else emptyMap()) }),
    mapOf("id" to "fastMode", "label" to "Fast Mode", "type" to "boolean", "description" to "Faster output, uses more of your limits"), // i18n-ignore: the server's words
    mapOf("id" to "ultracode", "label" to "Ultracode", "type" to "boolean", "description" to "Extra high effort plus multi-agent workflows"), // i18n-ignore: the server's words
)
