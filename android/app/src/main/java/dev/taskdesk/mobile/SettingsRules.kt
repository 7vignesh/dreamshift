package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.AccountUsage
import dev.taskdesk.mobile.api.ProviderUsage
import java.util.Locale

/**
 * The words and rules of Settings, the same as the iPhone's SettingsView, NotificationsView and BehaviorView
 * (ios/Dreamshift/NewTaskView.swift), and UsageView.swift. Pure, tested in SettingsRulesTest.
 */
object SettingsRules {

    /** The Behavior row's hint: what differs from the defaults, else "Default". */
    fun behaviorSummary(autoNext: Boolean, workingChip: Boolean, voiceOff: Boolean, linksInApp: Boolean, chatFullWidth: Boolean = false): String {
        val on = buildList {
            if (autoNext) add(tr("Next chat"))
            if (chatFullWidth) add(tr("Chat full width"))
            if (workingChip) add(tr("Working separately"))
            if (voiceOff) add(tr("Voice off"))
            if (linksInApp) add(tr("Links in app"))
        }
        return if (on.isEmpty()) tr("Default") else on.joinToString(" · ")
    }

    /** Only web pages open in the app; mailto:, tel:, taskdesk:// and the like go to the system as before. */
    fun isWeb(url: String): Boolean {
        val s = url.substringBefore(':', "").lowercase(Locale.ROOT)
        return s == "https" || s == "http"
    }

    /** Live text's language for Android's recognizer (one language at a time): "auto" is the phone's language when it is
     *  one the app speaks (I18n.kt), else English. */
    fun liveLocale(setting: String, phoneLanguage: String): String = when {
        setting != "auto" -> setting
        phoneLanguage.lowercase(Locale.ROOT).startsWith("de") -> "de-DE"
        phoneLanguage.lowercase(Locale.ROOT).startsWith("es") -> "es-ES"
        phoneLanguage.lowercase(Locale.ROOT).startsWith("fr") -> "fr-FR"
        else -> "en-US"
    }

    /** The text of the live preview: the finished pieces and the current guess. */
    fun liveJoin(done: List<String>, partial: String): String =
        (done + partial).map { it.trim() }.filter { it.isNotEmpty() }.joinToString(" ")

    // Usage (UsageView.swift)

    /** The state of an account as a shared server says it; a single computer (no `state`): from the other fields. */
    fun accountState(a: AccountUsage, now: Double = System.currentTimeMillis().toDouble()): String = a.state ?: when {
        a.expired == true -> "rejected"
        (a.limitedUntil ?: 0.0) > now -> "limited"
        else -> "ok"
    }

    /** The accounts the person may use, in their order. */
    fun shownAccounts(list: List<AccountUsage>): List<AccountUsage> =
        list.filter { it.mayUse != false }.sortedBy { it.rank ?: Int.MAX_VALUE }

    /** The state of one account row on Settings › AI providers and in the account switch, a Claude account's and an
     *  agent's (Codex, Antigravity, an ACP agent on its plan) alike: one badge set (the web's ModelsPage.tsx
     *  `accountState` and ProviderAccounts.tsx; the iPhone's AccountRowState). */
    sealed class RowState {
        /** Cannot run: Sign-in expired, Token rejected, No token, Not signed in or Not ready ([text]). */
        data class SignedOut(val text: String) : RowState()
        data object Skipped : RowState()
        /** At its usage limit until [until] (ms; null: not known). */
        data class Limited(val until: Double?) : RowState()
        /** At its usage cap until [until] (ms; null: not known). */
        data class Capped(val until: Double?) : RowState()
        /** The account new tasks take. */
        data object InUse : RowState()
        data object Ready : RowState()
        /** No badge (a Claude account this person may not use). */
        data object None : RowState()

        /** When a limited or capped account is usable again (the footer's "Usable again …"). */
        val usableAgain: Double? get() = when (this) { is Limited -> until; is Capped -> until; else -> null }
    }

    /** An account row's badge (red when it cannot run, [strong] the accent for the account in use); null for None.
     *  [reset]: a reset time in words ("03:00"). */
    data class RowBadge(val text: String, val bad: Boolean, val strong: Boolean)

    fun rowBadge(s: RowState, reset: (Double) -> String = { RemindTimes.text(it.toLong()) }): RowBadge? = when (s) {
        is RowState.SignedOut -> RowBadge(s.text, bad = true, strong = false)
        RowState.Skipped -> RowBadge(tr("Skipped"), bad = true, strong = false)
        is RowState.Limited -> RowBadge(s.until?.let { tr("Limited · {reset}", "reset" to reset(it)) } ?: tr("Limited"), bad = true, strong = false)
        is RowState.Capped -> RowBadge(s.until?.let { tr("At its cap · {reset}", "reset" to reset(it)) } ?: tr("At its cap"), bad = true, strong = false)
        RowState.InUse -> RowBadge(tr("In use"), bad = false, strong = true)
        RowState.Ready -> RowBadge(tr("Ready"), bad = false, strong = false)
        RowState.None -> null
    }

    /** A Claude account's row state (GET /api/accounts). [inUse]: "In use" from the server (InUseState.claude); null
     *  (an older server): the account's own `active`. */
    fun rowState(a: AccountUsage, now: Double = System.currentTimeMillis().toDouble(), inUse: Boolean? = null): RowState {
        if (a.expired == true) return RowState.SignedOut(tr("Sign-in expired"))
        when (accountState(a, now)) {
            "rejected" -> return RowState.SignedOut(tr("Token rejected"))
            "no-token" -> return RowState.SignedOut(tr("No token"))
            "problem" -> return RowState.Skipped
            "limited" -> return RowState.Limited(a.limitedUntil)
            "capped" -> return RowState.Capped(a.capped?.until)
        }
        if (a.hasToken == false) return RowState.SignedOut(tr("No token"))
        if (inUse ?: (a.active == true)) return RowState.InUse
        return if (a.mayUse == false) RowState.None else RowState.Ready
    }

    /** An agent's account row state ([inUse]: the account new tasks take, InUseState from the server). */
    fun rowState(a: ProviderUsage, inUse: Boolean, now: Double = System.currentTimeMillis().toDouble()): RowState = when {
        !a.ready -> RowState.SignedOut(if (Regex("^not signed in", RegexOption.IGNORE_CASE).containsMatchIn(a.status)) tr("Not signed in") else tr("Not ready"))
        limit(a, now) != null -> RowState.Limited(limit(a, now)?.resetsAt)
        capHit(a, now) != null -> RowState.Capped(capHit(a, now)?.until)
        inUse -> RowState.InUse
        else -> RowState.Ready
    }

    /** The badge of a Claude account card; null: none. */
    fun accountBadge(a: AccountUsage, now: Double = System.currentTimeMillis().toDouble(), reset: (Double) -> String = { RemindTimes.text(it.toLong()) }): RowBadge? =
        rowBadge(rowState(a, now), reset)

    /** The red line under an account: its problem, or the token-rejected hint. */
    fun accountProblem(a: AccountUsage, now: Double = System.currentTimeMillis().toDouble()): String? {
        val s = accountState(a, now)
        if (a.problem != null && (s == "problem" || s == "rejected")) return a.problem
        if (s == "rejected") return tr("Claude rejected its token. Sign it in again on your computer.")
        return null
    }

    fun tasksRunning(n: Int): String = when {
        n <= 0 -> tr("No chat running")
        else -> plural("1 chat running", "{n} chats running", n)
    }

    /** "checked 5 min ago"; null when the numbers were never read. */
    fun checkedAgo(at: Double?, now: Double = System.currentTimeMillis().toDouble()): String {
        at ?: return tr("not checked yet")
        val m = ((now - at) / 60_000).toLong()
        return when {
            m < 1 -> tr("checked just now")
            m < 60 -> tr("checked {n} min ago", "n" to m)
            m < 48 * 60 -> tr("checked {n} h ago", "n" to m / 60)
            else -> tr("checked {n} days ago", "n" to m / 1440)
        }
    }

    data class VendorSection(val id: String, val label: String, val providers: List<ProviderUsage>) {
        /** Something in it is ready to use now. */
        val ready: Boolean get() = providers.any { it.ready }
    }

    /** The order of the sections (web/vendors.ts `vendorOrder`): Claude always first (ready or not), then sections
     *  with something ready to use, then the rest, each part by name. Empty sections are left out by the caller. */
    fun <S> vendorOrder(sections: List<S>, label: (S) -> String, ready: (S) -> Boolean): List<S> =
        // The same name key as web/vendors.ts `nameKey`: lower case, no spaces ("OpenAI" before "Open source").
        sections.sortedWith(compareBy<S> { if (label(it) == "Claude") 0 else if (ready(it)) 1 else 2 }.thenBy { vendorFirst(label(it)) }.thenBy { label(it).lowercase().filterNot { c -> c.isWhitespace() } })

    /** Position among the big vendors (web/vendors.ts `VENDOR_FIRST`): Claude, OpenAI, Google, xAI; 4 for the rest. */
    private fun vendorFirst(label: String): Int = listOf("claude", "openai", "google", "xai").indexOf(label.lowercase().filterNot { c -> c.isWhitespace() }).let { if (it < 0) 4 else it }

    /** The text a list shows while no AI provider is set up (web/vendors.ts `NO_PROVIDER`): every provider named, none first. */
    const val NO_PROVIDER = "No AI provider yet. Add one: Claude, Google Antigravity, OpenAI Codex, OpenRouter, Ollama, LM Studio or any endpoint."

    /** One section of Settings › AI providers: the Claude accounts or a vendor of providers, all as equals. */
    sealed class UsageSection(val key: String, val label: String, val ready: Boolean) {
        class Claude(val accounts: List<AccountUsage>, ready: Boolean) : UsageSection("claude", "Claude", ready)
        class Vendor(val vendor: VendorSection) : UsageSection(vendor.id, vendor.label, vendor.ready)
    }

    /** The sections of Settings › AI providers in `vendorOrder`; Claude only when it has accounts to show. */
    fun usageSections(shown: List<AccountUsage>, providers: List<ProviderUsage>, now: Double = System.currentTimeMillis().toDouble()): List<UsageSection> {
        val all = byVendor(providers).map { UsageSection.Vendor(it) } +
            (if (shown.isNotEmpty()) listOf(UsageSection.Claude(shown, shown.any { it.effectiveState(now) == "ok" })) else emptyList())
        return vendorOrder(all, { it.label }, { it.ready })
    }

    fun vendorOf(kind: String): String = when (kind) { "antigravity" -> "google"; "codex" -> "openai"; else -> "open" }

    /** Providers other than the Claude accounts (which have a list of their own) by vendor (Google, OpenAI, Open source), in their order; empty sections left out. */
    fun byVendor(list: List<ProviderUsage>): List<VendorSection> {
        val others = list.filter { it.id != "claude" && it.kind != "claude" }
        return listOf("google" to "Google", "openai" to "OpenAI", "open" to tr("Open source")).mapNotNull { (id, label) ->
            others.filter { vendorOf(it.kind) == id }.takeIf { it.isNotEmpty() }?.let { VendorSection(id, label, it) }
        }
    }

    fun windowLabel(w: String) = when (w) { "5h" -> tr("5 hours"); "day", "daily" -> tr("Day"); "week", "weekly" -> tr("Week"); "month", "monthly" -> tr("Month"); else -> w }

    data class NamedWindow(val label: String, val pct: Double, val resetsAt: Double?)
    data class Group(val name: String, val windows: List<NamedWindow>, val limited: Boolean, val limitedUntil: Double?)

    /** A provider's usage by model group (Antigravity's Gemini vs Claude and GPT), in their order. */
    fun groups(p: ProviderUsage, now: Double = System.currentTimeMillis().toDouble()): List<Group> {
        val usage = p.usage.orEmpty()
        return usage.map { it.group }.distinct().map { name ->
            val wins = usage.filter { it.group == name }.map { NamedWindow(windowLabel(it.window), it.pct, it.resetsAt) }
            val full = wins.filter { it.pct >= 100 && (it.resetsAt == null || it.resetsAt > now) }
            Group(name, wins, full.isNotEmpty(), full.mapNotNull { it.resetsAt }.filter { it > now }.maxOrNull())
        }
    }

    /** A provider limited as a whole; `resetsAt`: when it is usable again (null: not known). */
    data class Limit(val resetsAt: Double?)

    /** Provider-wide limit (runtime, or every group at 100 %); null: not limited. */
    fun limit(p: ProviderUsage, now: Double = System.currentTimeMillis().toDouble()): Limit? {
        p.limitedUntil?.takeIf { it > now }?.let { return Limit(it) }
        val g = groups(p, now)
        if (g.isEmpty() || !g.all { it.limited }) return null
        val resets = g.mapNotNull { it.limitedUntil }.filter { it > now }
        return Limit(if (resets.size == g.size) resets.min() else null)
    }

    /** The account new tasks take ("In use"): the first of the agent's account rows that is ready, not at a limit and
     *  not at its usage cap. */
    fun inUseId(agent: ProviderUsage, now: Double = System.currentTimeMillis().toDouble()): String? =
        agent.accountRows.firstOrNull { it.ready && limit(it, now) == null && capHit(it, now) == null }?.id

    /** An agent's account at its usage cap; [until]: when it frees up (null: not known). */
    data class CapHit(val until: Double?)

    /** Whether a Codex, Antigravity or plan account is at its usage cap, like a Claude account (web/provideraccount.ts
     *  `capHit`, the server's fallback.ts overWindowCap): a 5-hour or weekly window at or over its cap whose reset has
     *  not passed; `until` the latest such reset. Null while it has room under its cap or has no cap. */
    fun capHit(a: ProviderUsage, now: Double = System.currentTimeMillis().toDouble()): CapHit? {
        val cap = a.cap ?: return null
        val usage = a.usage?.takeIf { it.isNotEmpty() } ?: return null
        var hit: CapHit? = null
        for ((c, name) in listOf(cap.fiveHour to "5h", cap.sevenDay to "week")) {
            if (c == null || c <= 0) continue
            for (w in usage) {
                if (w.window != name || w.pct < c || (w.resetsAt != null && w.resetsAt <= now)) continue
                if (hit == null || (w.resetsAt ?: Double.POSITIVE_INFINITY) > (hit.until ?: Double.POSITIVE_INFINITY)) hit = CapHit(w.resetsAt)
            }
        }
        return hit
    }

    /** An agent's account row badge: the one rule of every account row ([rowBadge]). */
    fun accountRowBadge(a: ProviderUsage, inUse: Boolean, now: Double = System.currentTimeMillis().toDouble(), reset: (Double) -> String = { RemindTimes.text(it.toLong()) }): RowBadge =
        rowBadge(rowState(a, inUse, now), reset) ?: RowBadge(tr("Ready"), bad = false, strong = false)

    /** Another agent's account a task's limit row offers next to the Claude accounts ("Use this account" moves the task
     *  there, the task `model` action with the account's id). */
    data class SwitchOption(val agent: ProviderUsage, val account: ProviderUsage)

    /** Every account row of an agent shown as accounts that is ready, not limited and not at its cap, except the one
     *  the task is on ([current]). The iPhone's `ProviderUsage.switchOptions`. */
    fun switchOptions(list: List<ProviderUsage>, current: String?, now: Double = System.currentTimeMillis().toDouble()): List<SwitchOption> =
        list.filter { it.showsAccounts }.flatMap { p ->
            p.accountRows.filter { it.id != current && it.ready && limit(it, now) == null && capHit(it, now) == null }.map { SwitchOption(p, it) }
        }

}
