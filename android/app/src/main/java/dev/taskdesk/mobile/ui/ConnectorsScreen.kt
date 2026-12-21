package dev.taskdesk.mobile.ui

import androidx.compose.material.icons.filled.Check
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.taskdesk.mobile.ConnectorRules
import dev.taskdesk.mobile.ConnectorRules.Action
import dev.taskdesk.mobile.SettingsTree
import dev.taskdesk.mobile.Store
import dev.taskdesk.mobile.api.Api
import dev.taskdesk.mobile.CatalogRules
import dev.taskdesk.mobile.api.CatalogItem
import dev.taskdesk.mobile.api.ConnectRequest
import dev.taskdesk.mobile.api.ConnectResult
import dev.taskdesk.mobile.api.connect
import dev.taskdesk.mobile.api.connectPrompt
import dev.taskdesk.mobile.api.LoginConnector
import dev.taskdesk.mobile.api.LoginSecret
import dev.taskdesk.mobile.api.LoginsPage
import dev.taskdesk.mobile.api.loginAgain
import dev.taskdesk.mobile.api.checkLogin
import dev.taskdesk.mobile.api.githubLogin
import dev.taskdesk.mobile.api.githubLoginState
import dev.taskdesk.mobile.api.githubSignedIn
import dev.taskdesk.mobile.api.kitRemove
import dev.taskdesk.mobile.api.kitRename
import dev.taskdesk.mobile.api.loginDevice
import dev.taskdesk.mobile.api.setConnectorLevel
import dev.taskdesk.mobile.api.loginDeviceState
import dev.taskdesk.mobile.api.logins
import dev.taskdesk.mobile.api.replaceSecret
import dev.taskdesk.mobile.vault.Note
import dev.taskdesk.mobile.tr
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Settings › Connectors (server/logins.ts, the iPhone's LoginsView.swift): everything your agents
 * use on the server, grouped by how it signs in, so whatever broke can be fixed from the phone. "Sign in again" opens
 * the provider's page in an in-app browser tab (a Custom Tab); the server finishes the sign-in and sends the browser to
 * taskdesk://logins, which brings the app back (MainActivity, `Store.loginReturn`). "Replace key" sends a new value
 * straight into the key store on the server. Values never show here. Below: the connectors that ask you (every task
 * needs the person's approval on the phone), also on a single computer where the rest is not per person.
 */
@Composable
fun ConnectorsScreen(
    api: Api,
    loginReturn: Store.LoginReturn?,
    offline: Boolean,
    onBroken: (Int) -> Unit,
    onOpenTask: (String) -> Unit = {},
    /** Connectors that ask you (asksYouSection in Protected.kt); null: the demo. */
    vault: dev.taskdesk.mobile.vault.VaultModel? = null,
    /** The GitHub row's detail: Settings › GitHub (the GitHub App and the repositories); null: not offered. */
    onGithub: (() -> Unit)? = null,
    /** The app talks to a shared server (where a connector's package runs: this server or this computer). */
    server: Boolean = false,
    onBack: () -> Unit,
) {
    val p = LocalPalette.current
    val vaultPage = vault?.page?.collectAsState()?.value
    val vaultBusy = vault?.busy?.collectAsState()?.value
    val now = Ticker()
    var removingAccount by remember { mutableStateOf<dev.taskdesk.mobile.vault.VaultAccount?>(null) }
    var earlier by remember { mutableStateOf(false) }
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var page by remember { mutableStateOf<LoginsPage?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var note by remember { mutableStateOf<Note?>(null) }
    var busy by remember { mutableStateOf<String?>(null) }
    var replacing by remember { mutableStateOf<Pair<LoginSecret, Boolean>?>(null) }
    var keysOpen by remember { mutableStateOf(false) }
    // Connectors › Per folder (GET/POST /api/connectors).
    var foldersOpen by remember { mutableStateOf(false) }
    // GitHub's own sign-in (git, gh and the github connector): signed in on the server (null: not known yet), and a
    // sign-in with a code while it runs (its id, then the code and GitHub's page).
    var github by remember { mutableStateOf<Boolean?>(null) }
    var githubChecked by remember { mutableStateOf(false) }
    var githubCode by remember { mutableStateOf<Pair<String, dev.taskdesk.mobile.api.GithubDevice?>?>(null) }
    // A Microsoft account's sign-in with a code (POST /api/logins/device): whose, its id, and the code once it is there.
    // The connector whose Remove waits for its confirmation.
    var removing by remember { mutableStateOf<String?>(null) }
    // The connector whose account name is being changed (Rename), and the name typed.
    var renaming by remember { mutableStateOf<LoginConnector?>(null) }
    var accountDraft by remember { mutableStateOf("") }
    // Connect a service: the whole catalog (ConnectorCatalog.kt) and the entry whose sheet is open.
    val catalog = remember { CatalogModel(api, scope) }
    var sheet by remember { mutableStateOf<CatalogSheet?>(null) }
    // A connector that was added but whose sign-in did not start: its entry, its name and why (Do it for me finishes it).
    var finish by remember { mutableStateOf<Triple<CatalogItem, String, String>?>(null) }
    // The entry a one-tap Connect (or a pasted address) is connecting.
    var connecting by remember { mutableStateOf<String?>(null) }
    // The kit's command that signs a just-added connector in, shown under its note while that note stands.
    var signInCommand by remember { mutableStateOf<Pair<Note, String>?>(null) }
    // The connector whose level choice is open.
    var leveling by remember { mutableStateOf<LoginConnector?>(null) }
    var codeSignIn by remember { mutableStateOf<Triple<String, String, dev.taskdesk.mobile.api.CodeSignIn?>?>(null) }
    val ago = { iso: String -> runCatching { ago(java.time.Instant.parse(iso).toEpochMilli()) }.getOrDefault("").replaceFirstChar { it.lowercase() } }

    suspend fun load() {
        runCatching { api.logins() }
            .onSuccess { page = it; error = null; onBroken(it.broken.size) }
            .onFailure { error = it.message }
    }
    LaunchedEffect(Unit) { load() }
    // The catalog shows on a shared server and on a computer for one person alike (there the kit runs as the service's
    // own user and "Asks you" is off), so it loads once the page is there.
    LaunchedEffect(page != null) { if (page != null && catalog.answer == null) catalog.load() }
    // While the server still reads the MCP Registry for the first time, the catalog asks again every few seconds.
    LaunchedEffect(catalog.answer?.indexing == true) {
        while (catalog.answer?.indexing == true) { delay(5_000); catalog.load() }
    }
    LaunchedEffect(Unit) {
        github = runCatching { api.githubSignedIn() }.getOrNull()
        githubChecked = true
    }
    // Back from a sign-in page: how it went, and the new state.
    LaunchedEffect(loginReturn) {
        val r = loginReturn ?: return@LaunchedEffect
        note = Note(r.ok, ConnectorRules.returnNote(r.name, r.ok, r.error))
        load()
    }

    fun signIn(name: String) = scope.launch {
        busy = name
        runCatching { api.loginAgain(name) }
            .onSuccess { start -> if (start.url.isBlank()) note = Note(false, tr("{name}: no sign-in address", "name" to name)) else openInAppTab(ctx, start.url) }
            .onFailure { note = Note(false, "$name: ${it.message}") }
        busy = null
    }

    // A Microsoft account: the server gets a code; it shows on top until the sign-in ends (every 2 s), then the list again.
    fun codeLogin(name: String) = scope.launch {
        if (codeSignIn != null) return@launch
        busy = name
        runCatching { api.loginDevice(name) }
            .onSuccess { codeSignIn = Triple(name, it, null) }
            .onFailure { note = Note(false, "$name: ${it.message}") }
        busy = null
    }
    LaunchedEffect(codeSignIn?.second) {
        val (name, id) = codeSignIn ?: return@LaunchedEffect
        // A failed read is tried again (a moment offline); five in a row (the sign-in is gone) end it.
        var misses = 0
        while (true) {
            val s = runCatching { api.loginDeviceState(id) }.getOrNull()
            misses = if (s == null) misses + 1 else 0
            if (s != null && !s.done) codeSignIn = Triple(name, id, s)
            else if (s != null || misses >= 5) {
                // The list first: clearing the sign-in ends this effect (its key changes).
                note = Note(s?.ok == true, ConnectorRules.returnNote(name, s?.ok == true, s?.error))
                load()
                codeSignIn = null
                return@LaunchedEffect
            }
            delay(2_000)
        }
    }

    // GitHub by device code (the web's Sign in to GitHub, the phones' first start): the code shows on top until it ends.
    fun githubSignIn() = scope.launch {
        if (githubCode != null) return@launch
        busy = "github"
        runCatching { api.githubLogin() }
            .onSuccess { githubCode = it to null }
            .onFailure { note = Note(false, "GitHub: ${it.message}") } // i18n-ignore: a name
        busy = null
    }
    LaunchedEffect(githubCode?.first) {
        val id = githubCode?.first ?: return@LaunchedEffect
        var misses = 0
        while (true) {
            val s = runCatching { api.githubLoginState(id) }.getOrNull()
            misses = if (s == null) misses + 1 else 0
            if (s != null && !s.done) githubCode = id to s
            else if (s != null || misses >= 5) {
                note = if (s?.ok == true) Note(true, tr("GitHub is connected")) else Note(false, tr("The sign-in did not finish. Try again."))
                github = runCatching { api.githubSignedIn() }.getOrNull() ?: github
                load()
                githubCode = null
                return@LaunchedEffect
            }
            delay(2_000)
        }
    }

    // Connect a catalog entry without an agent (POST /api/connectors/connect): what it still needs keeps the sheet open
    // with those fields marked; else the sheet closes and the sign-in follows as the server says (a page, a code, done).
    suspend fun connectEntry(e: CatalogItem, r: ConnectRequest): SheetOutcome {
        val res = runCatching { api.connect(r) }.getOrElse { return SheetOutcome.Failed(it.message ?: tr("It did not connect.")) }
        val ok = when (res) {
            is ConnectResult.Missing -> return SheetOutcome.Missing(res.error, res.missing)
            is ConnectResult.Ok -> res.answer
        }
        sheet = null
        finish = null
        when (val next = CatalogRules.next(ok)) {
            is CatalogRules.Next.Done -> note = Note(true, tr("{name} is connected. Your chats get it from their next turn.", "name" to e.title))
            is CatalogRules.Next.Open -> openInAppTab(ctx, next.url)
            is CatalogRules.Next.Device -> if (next.provider == "github") githubSignIn() else codeLogin(next.name)
            is CatalogRules.Next.Command -> Note(true, CatalogRules.commandNote(e.title, server)).let { n -> note = n; signInCommand = n to next.command }
            is CatalogRules.Next.Failed -> {
                note = Note(false, tr("{name} was added, but its sign-in did not start: {why}", "name" to e.title, "why" to next.error))
                finish = Triple(e, next.name, next.error)
            }
        }
        load()
        catalog.load()
        return SheetOutcome.Close
    }

    // Connect without the sheet's form: a row's one tap (set up here and asking for nothing) or a pasted address. What
    // it still needs opens the sheet with the form and those fields marked.
    fun connectAtOnce(e: CatalogItem, level: String) = scope.launch {
        connecting = e.id
        when (val o = connectEntry(e, ConnectRequest(id = e.id, level = level))) {
            SheetOutcome.Close -> Unit
            is SheetOutcome.Missing -> sheet = CatalogSheet(e, form = true, missing = o.missing)
            is SheetOutcome.Failed -> note = Note(false, "${e.title}: ${o.error}")
        }
        connecting = null
    }
    fun quickConnect(e: CatalogItem) {
        if (CatalogRules.oneClick(e)) connectAtOnce(e, "free") else sheet = CatalogSheet(e, form = true)
    }

    // Do it for me: a chat whose agent connects the entry, with the server's brief (the same text on every app); `name`
    // and `failed` finish a connector that was added but did not sign in. The server's error comes back to show.
    suspend fun doItForMe(e: CatalogItem, name: String? = null, failed: String? = null): String? =
        runCatching { api.newTask(api.connectPrompt(e.id, name, failed), "~", null) }
            .fold({ sheet = null; finish = null; onOpenTask(it.id); null }, { it.message ?: tr("It did not start.") })

    // Remove a connector from the server (after the confirmation).
    fun remove(name: String) = scope.launch {
        busy = name
        runCatching { api.kitRemove(name) }
            .onSuccess { load(); note = Note(true, tr("{name} removed.", "name" to name)) }
            .onFailure { note = Note(false, "$name: ${it.message}") }
        busy = null
    }

    // Check (the web's): the connector, then each key it uses where a check is known; the result as a note.
    fun check(name: String) = scope.launch {
        val c = page?.connectors?.firstOrNull { it.name == name } ?: return@launch
        busy = name
        runCatching {
            val (r, pg) = api.checkLogin(mapOf("connector" to name))
            page = pg
            if (r?.ok == false) return@runCatching Note(false, "$name: ${r.error ?: tr("the check failed")}")
            val results = mutableListOf<String>()
            var ok = true
            for (k in ConnectorRules.keysOf(c)) {
                val s = page?.secrets?.firstOrNull { it.id == k } ?: continue
                if (s.checkable == false) continue
                val (kr, kp) = api.checkLogin(mapOf("service" to s.service, "name" to s.name))
                page = kp
                if (kr?.ok == false) ok = false
                results += kr?.detail ?: if (kr?.ok == true) tr("{name} works", "name" to s.name) else tr("{name} not checked", "name" to s.name)
            }
            Note(ok, ConnectorRules.checkNote(c, results))
        }
            .onSuccess { note = it; page?.let { p -> onBroken(p.broken.size) } }
            .onFailure { note = Note(false, "$name: ${it.message}") }
        busy = null
    }

    // A connector's level. Loosening it (toward "Fills at once") asks for fingerprint or face first.
    fun setLevel(c: LoginConnector, level: String) = scope.launch {
        if (level == c.levelNow) return@launch
        if (ConnectorRules.loosens(c.levelNow, level)) {
            val confirmed = runCatching {
                dev.taskdesk.mobile.secure.Auth.confirm(tr("Change the level"), tr("Let agents use {name} with less asking: {level}", "name" to c.name, "level" to tr(ConnectorRules.levelText(level))))
            }
            confirmed.exceptionOrNull()?.let { if (it !is dev.taskdesk.mobile.secure.Cancelled) note = Note(false, it.message ?: "") }
            if (confirmed.getOrNull() != true) return@launch
        }
        busy = c.name
        runCatching { api.setConnectorLevel(c.name, level) }
            .onSuccess { (pending, pg) -> page = pg; onBroken(pg.broken.size); note = Note(true, ConnectorRules.levelNote(c.name, level, pending)) }
            .onFailure { note = Note(false, "${c.name}: ${it.message}") }
        busy = null
    }

    // Rename: its account name (linear → linear-work); its sign-in, keys and level stay.
    fun rename(c: LoginConnector, draft: String) = scope.launch {
        val account = CatalogRules.accountName(draft)
        if (account == (c.account ?: "")) return@launch
        busy = c.name
        runCatching { api.kitRename(c.name, account) }
            .onSuccess { to -> load(); note = Note(true, tr("{name} is now {to}.", "name" to c.name, "to" to to)) }
            .onFailure { note = Note(false, "${c.name}: ${it.message}") }
        busy = null
    }

    fun run(a: Action) = when (a) {
        is Action.SignIn -> { signIn(a.name); Unit }
        is Action.CodeSignIn -> { codeLogin(a.name); Unit }
        is Action.Check -> { check(a.name); Unit }
        is Action.Level -> leveling = page?.connectors?.firstOrNull { it.name == a.name }
        is Action.Key -> replacing = a.secret to a.add
        is Action.Rename -> page?.connectors?.firstOrNull { it.name == a.name }?.let { accountDraft = it.account.orEmpty(); renaming = it }
        is Action.Remove -> removing = a.name
        Action.GithubSignIn -> { githubSignIn(); Unit }
    }

    if (earlier && vaultPage != null) {
        androidx.activity.compose.BackHandler { earlier = false }
        EarlierAccessScreen(vaultPage) { earlier = false }
        return
    }
    if (foldersOpen) {
        androidx.activity.compose.BackHandler { foldersOpen = false }
        FolderConnectorsPage(api, offline) { foldersOpen = false }
        return
    }
    // Connectors › Keys and tokens: every key with its state, Replace key on each (the web's row opens Settings › Passwords and keys › Keys).
    if (keysOpen) {
        androidx.activity.compose.BackHandler { keysOpen = false }
        Page(tr(SettingsTree.Connectors.KEYS), { keysOpen = false }) {
            note?.let { n -> item { NoteRow(n) } }
            val pg = page
            if (pg == null && error == null) item { SkeletonRows(3, leading = SkeletonLeading.ICON, trailing = SkeletonTrailing.VALUE) }
            else if (pg == null || pg.secrets.isEmpty()) item { Foot(tr("No keys yet.")) }
            else {
                item {
                    Panel {
                        pg.secrets.sortedBy { it.label.lowercase() }.forEachIndexed { i, s ->
                            if (i > 0) HorizontalDivider(color = p.line)
                            SecretRow(s, pg, busy == s.id, offline, ago) { replacing = s to false }
                        }
                    }
                }
                item { Foot(tr("Keys your agents, connectors and models use. Only names show; a new value goes straight into your key store on the server.")) }
            }
        }
    } else Page(tr(SettingsTree.section("connectors").key), onBack, onRefresh = {
        // Pull down: the list and GitHub's sign-in again, as the iPhone's .refreshable and the web's refresh.
        load()
        catalog.load()
        github = runCatching { api.githubSignedIn() }.getOrNull() ?: github
    }) {
        note?.let { n -> item { NoteRow(n) } }
        signInCommand?.takeIf { it.first === note }?.let { (_, c) -> item { CodeCopyLine(c, Modifier.padding(horizontal = 16.dp)) } }
        finish?.let { (e, name, why) ->
            item {
                TextButton(onClick = { scope.launch { doItForMe(e, name, why)?.let { note = Note(false, "${e.title}: $it") } } }, enabled = !offline, modifier = Modifier.padding(horizontal = 8.dp)) {
                    Text(tr("Do it for me"), fontWeight = FontWeight.SemiBold)
                }
            }
        }
        error?.let { e -> item { Text(e, color = p.danger, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(16.dp)) } }
        codeSignIn?.let { (name, _, s) -> item { CodeSignInPanel(name, s) } }
        githubCode?.let { (_, s) -> item { GithubCodePanel(s) } }
        // Connect a service: the whole catalog (search, filters, results, Paste an address or a manifest).
        fun androidx.compose.foundation.lazy.LazyListScope.connectService() {
            item { Head(tr(SettingsTree.Connectors.CONNECT_SERVICE)) }
            catalogSection(
                api, catalog, offline, connecting,
                onOpen = { e, form -> sheet = CatalogSheet(e, form) },
                onConnect = { quickConnect(it) },
                onAddress = { CatalogRules.entryOf(it).let { e -> connectAtOnce(e, CatalogRules.startLevel(e, page?.available == true)) } },
            )
        }
        val pg = page
        when {
            pg == null -> if (error == null) item { SkeletonRows(4, leading = SkeletonLeading.ICON, trailing = SkeletonTrailing.CHEVRON) }
            !pg.available -> {
                // A computer for one person: no per-person list, but the same catalog ("Asks you" off).
                item { Foot(tr("Connectors are per person on a shared server. This Dreamshift uses the computer's own sign-ins.")) }
                connectService()
            }
            else -> {
                // Needs you (the spec's blocks: Needs you, Connected, Connect a service): what does not work now, each with
                // the one button that fixes it. Shown only while something needs you, as on the web.
                if (pg.broken.isNotEmpty()) {
                    item { Head(tr(SettingsTree.Connectors.NEEDS_YOU)) }
                    item {
                        Panel {
                            pg.broken.forEachIndexed { i, b ->
                                if (i > 0) HorizontalDivider(color = p.line)
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Column(Modifier.weight(1f)) {
                                        Text(b.name, color = p.ink, fontWeight = FontWeight.SemiBold)
                                        Text(b.reason, style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
                                    }
                                    val fix = ConnectorRules.fix(b, pg)
                                    if (busy == b.name || busy == b.id) BusyMark()
                                    else if (fix != null) TextButton(onClick = { run(fix) }, enabled = !offline) { Text(fix.label, fontWeight = FontWeight.SemiBold) }
                                }
                            }
                        }
                    }
                }
                // Connected: every connector that works now, by name; each row says how it gets in.
                item { Head(tr(SettingsTree.Connectors.CONNECTED)) }
                item {
                    Panel {
                        val ok = pg.connectors.filter { !ConnectorRules.isBad(it, pg) }.sortedBy { it.name.lowercase() }
                        if (ok.isEmpty()) Text(tr("None yet"), color = p.inkFaint)
                        ok.forEachIndexed { i, c ->
                            if (i > 0) HorizontalDivider(color = p.line)
                            ConnectorRow(c, pg, busy == c.name, offline, ago, ::run, onLevel = { l -> setLevel(c, l) }, onGithub = onGithub)
                        }
                        if (ok.isNotEmpty()) HorizontalDivider(color = p.line)
                        Row(Modifier.fillMaxWidth().clickable { keysOpen = true }.padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(tr(SettingsTree.Connectors.KEYS), color = p.ink, fontWeight = FontWeight.Medium)
                                Text(tr("Every key, with its level and what uses it"), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
                            }
                            Text("›", color = p.inkFaint) // i18n-ignore: a chevron
                        }
                        HorizontalDivider(color = p.line)
                        Row(Modifier.fillMaxWidth().clickable { foldersOpen = true }.padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(tr("Per folder"), color = p.ink, fontWeight = FontWeight.Medium)
                                Text(tr("Which connectors the chats in a folder get"), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
                            }
                            Text("›", color = p.inkFaint) // i18n-ignore: a chevron
                        }
                    }
                }
                // Sign-ins: GitHub's own (git, gh and the github connector), as on the web's Connectors page.
                item { Head(tr("Sign-ins")) }
                item {
                    Panel {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text("GitHub", color = p.ink, fontWeight = FontWeight.SemiBold) // i18n-ignore: a name
                                if (github == null && !githubChecked) Skeleton(width = 72.dp, height = 12.dp)
                                else Text(when (github) { true -> tr("Signed in"); false -> tr("Not signed in"); null -> "" }, style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
                            }
                            when {
                                busy == "github" -> BusyMark()
                                github == false -> TextButton(onClick = { githubSignIn() }, enabled = !offline && busy == null && githubCode == null) { Text(tr("Sign in to GitHub"), fontWeight = FontWeight.SemiBold) }
                            }
                        }
                        // The GitHub row's detail (the web's "GitHub App and repositories"): Settings › GitHub.
                        if (onGithub != null) TextButton(onClick = onGithub) { Text(tr("GitHub App and repositories"), fontWeight = FontWeight.SemiBold) }
                    }
                }
                item { Foot(tr("Every connector that works now, by name; each row says how it gets in")) }
                connectService()
            }
        }
        // The phone's own blocks at the page's end (the spec: approvals happen on the phone).
        if (vault != null && vaultPage != null) asksYouSection(vault, vaultPage, vaultBusy, now, onEarlier = { earlier = true }) { removingAccount = it }
    }
    removingAccount?.let { a -> if (vault != null) AsksYouRemoveDialog(vault, a) { removingAccount = null } }

    // A catalog entry's detail sheet with its connect form. "Asks you" is there on a shared server (the approval goes to
    // your phone); on a computer for one person it is off.
    sheet?.let { sh ->
        val e = sh.e
        ConnectSheet(api, e, asksYou = page?.available == true, server = server, offline = offline, startForm = sh.form, startMissing = sh.missing,
            onConnect = { r -> connectEntry(e, r) }, onDoItForMe = { doItForMe(e) }, onDismiss = { sheet = null })
    }

    // Remove: confirmed first (it ends the connector for every task).
    removing?.let { name ->
        val close = { removing = null }
        AlertDialog(
            onDismissRequest = close,
            title = { Text(tr("Remove {name}?", "name" to name)) },
            text = { Text(tr("Your chats lose it from their next turn. Its level goes with it.")) },
            confirmButton = { TextButton(onClick = { close(); remove(name) }) { Text(tr("Remove"), color = p.danger, fontWeight = FontWeight.SemiBold) } },
            dismissButton = { TextButton(onClick = close) { Text(tr("Cancel")) } },
        )
    }

    // Rename: the account name, with the name it becomes.
    renaming?.let { c ->
        val close = { renaming = null }
        AlertDialog(
            onDismissRequest = close,
            title = { Text(tr("Rename…")) },
            text = {
                Column {
                    OutlinedTextField(
                        value = accountDraft,
                        onValueChange = { accountDraft = it.take(40) },
                        singleLine = true,
                        placeholder = { Text(tr("Account name, like work")) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Text(tr("Becomes {name}", "name" to ConnectorRules.renamed(c, accountDraft)), style = MaterialTheme.typography.bodySmall, color = p.inkMuted, modifier = Modifier.padding(top = 8.dp))
                }
            },
            confirmButton = { TextButton(onClick = { close(); rename(c, accountDraft) }) { Text(tr("Rename"), fontWeight = FontWeight.SemiBold) } },
            dismissButton = { TextButton(onClick = close) { Text(tr("Cancel")) } },
        )
    }

    // Level: the levels it can have, the current one ticked (the web's level form).
    leveling?.let { c ->
        val close = { leveling = null }
        AlertDialog(
            onDismissRequest = close,
            title = { Text(tr("Level")) },
            text = {
                Column {
                    Text(c.name, style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
                    ConnectorRules.LEVELS.filter { it in c.levelChoices }.forEach { l ->
                        Row(Modifier.fillMaxWidth().clickable { close(); setLevel(c, l) }.padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text(tr(ConnectorRules.levelText(l)), Modifier.weight(1f), color = p.ink, fontWeight = if (l == c.levelNow) FontWeight.SemiBold else FontWeight.Normal)
                            if (l == c.levelNow) Icon(Icons.Filled.Check, tr("Current"), Modifier.size(IconSize.inline), tint = p.ink)
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = close) { Text(tr("Cancel")) } },
        )
    }

    replacing?.let { (s, add) ->
        var value by remember(s.id) { mutableStateOf("") }
        val close = { replacing = null }
        AlertDialog(
            onDismissRequest = close,
            title = { Text(if (add) tr("Add key") else tr("Replace key")) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(s.label, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
                    OutlinedTextField(
                        value, { value = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text(tr("New value")) },
                        visualTransformation = PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
                    )
                    Text(tr("Paste the new key from the service. It is stored on the server and checked; it never shows again. Agents use it from their next step."),
                        style = MaterialTheme.typography.bodySmall, color = p.inkFaint)
                }
            },
            confirmButton = {
                TextButton(enabled = value.isNotEmpty(), onClick = {
                    val v = value
                    close()
                    busy = s.id
                    scope.launch {
                        runCatching { api.replaceSecret(s.service, s.name, v) }
                            .onSuccess { (r, pg) -> page = pg; onBroken(pg.broken.size); note = Note(r?.ok != false, ConnectorRules.replacedNote(s, r?.ok, r?.detail)) }
                            .onFailure { note = Note(false, "${s.label}: ${it.message}") }
                        busy = null
                    }
                }) { Text(tr("Save")) }
            },
            dismissButton = { TextButton(onClick = close) { Text(tr("Cancel")) } },
        )
    }
}

/**
 * A connector's row (web/Logins.tsx connectorRow): a dot, the name and its account's email (what broke in red instead),
 * then the icon columns how it gets in · its state · extras (GitHub's repositories, a key at another level) and its level
 * (a menu that spells the levels out); the one fix as a button while it is broken; the rest in ⋮.
 */
@Composable
private fun ConnectorRow(c: LoginConnector, page: LoginsPage, busy: Boolean, offline: Boolean, ago: (String) -> String, run: (Action) -> Unit, onLevel: (String) -> Unit, onGithub: (() -> Unit)?) {
    val bad = ConnectorRules.isBad(c, page)
    val base = ConnectorRules.rowActions(c, page)
    // The level is the row's own button now; the one clear action is a button only while the row is broken (web: the fix).
    val more = ConnectorRules.moreActions(c).filter { it !is Action.Level }
    val primary = base.primary?.takeIf { bad }
    val menu = listOfNotNull(base.primary?.takeIf { !bad }) + base.menu + more
    val level = c.levelNow
    val sub = if (bad) ConnectorRules.sub(c, page, ago) else c.email
    CellRow(c.name, sub = sub, bad = bad, lead = { Dot(if (level == "never") DotTone.muted else if (bad) DotTone.bad else DotTone.ok) }) {
        val access = ConnectorRules.access(c)
        IconCell(access.tip, LineIcons.named(access.icon))
        if (busy) Box(Modifier.size(Cell.SIZE), contentAlignment = Alignment.Center) { ShimmerMark(size = 16.dp) }
        else {
            val st = if (bad) null else ConnectorRules.status(c, page, ago) { iso -> dayOf(iso) }
            IconCell(st?.tip, st?.let { LineIcons.named(it.icon) }, toneOf(st?.tone))
        }
        if (ConnectorRules.isGithub(c) && onGithub != null) Tip(tr("The GitHub App and the repositories agents may use")) {
            IconButton(onClick = onGithub, modifier = Modifier.size(Cell.SIZE + 8.dp)) { Icon(LineIcons.Folder, tr("GitHub App and repositories"), Modifier.size(Cell.ICON), tint = LocalPalette.current.inkMuted) }
        } else {
            val ex = ConnectorRules.extra(c, page) { k -> page.secrets.firstOrNull { it.id == k }?.level }
            IconCell(ex?.tip, ex?.let { LineIcons.named(it.icon) })
        }
        if (c.levelChoices.size > 1) LevelButton(level, c.levelChoices, enabled = !offline && !busy, off = { ConnectorRules.levelOff(c, it) }, onPick = onLevel)
        else LevelCell(level, "${tr(ConnectorRules.levelText(level))} · ${tr(Levels.tip(level))}")
        primary?.let { a -> TextButton(onClick = { run(a) }, enabled = !offline && !busy) { Text(a.label, fontWeight = FontWeight.SemiBold) } }
        if (menu.isNotEmpty()) {
            var open by remember { mutableStateOf(false) }
            Box {
                IconButton(onClick = { open = true }, enabled = !offline && !busy, modifier = Modifier.size(36.dp)) { Icon(Icons.Filled.MoreVert, tr("More for {name}", "name" to c.name), tint = LocalPalette.current.inkMuted) }
                DropdownMenu(open, { open = false }) {
                    menu.forEach { a -> DropdownMenuItem(text = { Text(a.label) }, onClick = { open = false; run(a) }) }
                }
            }
        } else Spacer(Modifier.width(36.dp))
    }
}

private fun toneOf(t: String?): CellTone = when (t) { "bad" -> CellTone.BAD; "ok" -> CellTone.OK; else -> CellTone.NONE }

/** "17 Dec" in the app's language (an account's sign-in ends on that day). */
private fun dayOf(iso: String): String = runCatching {
    java.time.format.DateTimeFormatter.ofPattern(if (dev.taskdesk.mobile.I18n.lang == dev.taskdesk.mobile.Lang.DE) "d. MMM" else "d MMM", dev.taskdesk.mobile.I18n.locale).format(java.time.OffsetDateTime.parse(iso))
}.getOrElse { iso.take(10) }

/** A Microsoft account's sign-in: the code from the server (a copy line) and Microsoft's page, until it ends. */
@Composable
private fun CodeSignInPanel(name: String, s: dev.taskdesk.mobile.api.CodeSignIn?) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    val clip = LocalClipboardManager.current
    var copied by remember(s?.code) { mutableStateOf(false) }
    val url = s?.url.orEmpty()
    Column {
        Head(name)
        Panel {
            val code = s?.code
            if (code == null) ShimmerText(tr("Getting a code from Microsoft…"))
            else Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(tr("Enter this code at Microsoft:"), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(code, Modifier.weight(1f), fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold, color = p.ink)
                    TextButton(onClick = { clip.setText(AnnotatedString(code)); copied = true }) { Text(if (copied) tr("Copied") else tr("Copy")) }
                }
                TextButton(onClick = { dev.taskdesk.mobile.setup.openUrl(ctx, url) }) { Text(tr("Open Microsoft"), fontWeight = FontWeight.SemiBold) }
                Text(tr("Finish signing in at Microsoft. Dreamshift continues automatically."), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
            }
        }
    }
}

/** GitHub's sign-in: the one-time code (copy) and GitHub's device page, until it ends (the phones' first start too). */
@Composable
internal fun GithubCodePanel(s: dev.taskdesk.mobile.api.GithubDevice?) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    val clip = LocalClipboardManager.current
    var copied by remember(s?.code) { mutableStateOf(false) }
    Column {
        Head("GitHub") // i18n-ignore: a name
        Panel {
            val code = s?.code
            if (code == null) ShimmerText(tr("Starting…"))
            else Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(tr("Type this code on GitHub:"), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(code, Modifier.weight(1f), fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold, color = p.ink)
                    TextButton(onClick = { clip.setText(AnnotatedString(code)); copied = true }) { Text(if (copied) tr("Copied") else tr("Copy")) }
                }
                TextButton(onClick = { dev.taskdesk.mobile.setup.openUrl(ctx, s.url.ifEmpty { "https://github.com/login/device" }) }) { Text(tr("Open github.com/login/device"), fontWeight = FontWeight.SemiBold) }
                Text(tr("Finish signing in on GitHub. Dreamshift continues automatically."), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
            }
        }
    }
}

/** A key in Keys and tokens (web Secrets.tsx row): its name, a red line only when it broke, then its check and its level as
 *  icons (the words on a long press), and Replace key. */
@Composable
private fun SecretRow(s: LoginSecret, page: LoginsPage, busy: Boolean, offline: Boolean, ago: (String) -> String, onReplace: () -> Unit) {
    val bad = page.broken.any { it.id == "secret:${s.id}" } || s.check?.ok == false
    val gateway = ConnectorRules.isGateway(s)
    CellRow(s.label, sub = if (gateway) tr("Dreamshift's own key to your connectors") else if (bad) ConnectorRules.sub(s, ago) else null, bad = bad && !gateway, mono = true) {
        val ch = s.check
        when {
            bad -> IconCell(ConnectorRules.sub(s, ago), LineIcons.Warn, CellTone.BAD)
            ch?.ok == true -> IconCell(tr("Works · {when}", "when" to ago(ch.at)), LineIcons.Check, CellTone.OK)
            else -> IconCell(ConnectorRules.sub(s, ago), LineIcons.Clock)
        }
        LevelCell(s.level)
        if (busy) Box(Modifier.size(Cell.SIZE + 8.dp), contentAlignment = Alignment.Center) { ShimmerMark(size = 16.dp) }
        else if (!gateway) Tip(tr("Replace key")) {
            IconButton(onClick = onReplace, enabled = !offline, modifier = Modifier.size(Cell.SIZE + 8.dp)) { Icon(LineIcons.Pencil, tr("Replace key"), Modifier.size(Cell.ICON), tint = LocalPalette.current.inkMuted) }
        } else Spacer(Modifier.width(Cell.SIZE + 8.dp))
    }
}

@Composable
private fun StatusDot(tone: DotTone) {
    Dot(tone)
    Spacer(Modifier.width(DOT_GAP))
}

@Composable
private fun BusyMark() = ShimmerMark(Modifier.padding(horizontal = 12.dp), size = 18.dp)

/**
 * A page in an in-app browser tab (a Custom Tab, through the browser's own protocol, no extra library): the sign-in
 * keeps the browser's cookies and passkeys, and its end (taskdesk://logins) brings the app back, which closes the tab.
 * A browser without Custom Tabs opens it as a normal page.
 */
internal fun openInAppTab(ctx: Context, url: String) {
    val i = Intent(Intent.ACTION_VIEW, Uri.parse(url))
    i.putExtras(Bundle().apply { putBinder("android.support.customtabs.extra.SESSION", null) })
    runCatching { ctx.startActivity(i) }
}
