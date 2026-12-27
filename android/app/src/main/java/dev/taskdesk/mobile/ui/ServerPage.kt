package dev.taskdesk.mobile.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.material3.Button
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import dev.taskdesk.mobile.api.MeshPage
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.text.style.TextOverflow
import dev.taskdesk.mobile.Pairing
import dev.taskdesk.mobile.ServerEntry
import dev.taskdesk.mobile.Servers
import dev.taskdesk.mobile.ServerInfo
import dev.taskdesk.mobile.SettingsTree
import dev.taskdesk.mobile.vault.Note
import dev.taskdesk.mobile.api.Api
import dev.taskdesk.mobile.api.Me
import dev.taskdesk.mobile.api.ServerUpdate
import dev.taskdesk.mobile.api.ServerSecurity
import dev.taskdesk.mobile.api.ApiException
import dev.taskdesk.mobile.SecurityRules
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.RadioButton
import androidx.compose.ui.semantics.Role
import dev.taskdesk.mobile.api.TrackReport
import dev.taskdesk.mobile.api.VersionInfo
import dev.taskdesk.mobile.plural
import dev.taskdesk.mobile.tr
import dev.taskdesk.mobile.CareRules
import dev.taskdesk.mobile.UpdateBefore
import dev.taskdesk.mobile.UpdateFeed
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/** What the Server row and page know of the server: its mode (server or a computer), version and updates. */
data class ServerState(val version: VersionInfo? = null, val update: ServerUpdate? = null, val track: TrackReport? = null) {
    /** A server (shared or not); a single computer's Dreamshift says `mac`. */
    val isServer: Boolean get() = version?.mode == "server" || update != null
    val behind: VersionInfo.Behind? get() = update?.version?.behind ?: version?.behind
}

/** One load for the Settings row and the page: the version (both modes), and on a server its updates. */
suspend fun loadServer(api: Api, build: Long = 0, version: String? = null): ServerState {
    val v = runCatching { api.version() }.getOrNull()
    val u = if (v?.mode == "mac") null else runCatching { api.serverUpdate() }.getOrNull()
    val t = if (build > 0) runCatching { api.track(build, version) }.getOrNull() else null
    return ServerState(v, u, t)
}

/** This app's version as every app shows it, "0.3.3 (build 195)": versionName (package.json's) and versionCode. */
fun appVersionLabel(context: android.content.Context): String? = runCatching {
    val info = context.packageManager.getPackageInfo(context.packageName, 0)
    ServerInfo.appVersion(info.versionName, appBuild(context).takeIf { it > 0 }?.toString())
}.getOrNull()

/** This app's versionName (package.json's version). */
fun appVersionName(context: android.content.Context): String? = runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull()

/** This app's versionCode, the build the server compares with its channels (server/track.ts). */
fun appBuild(context: android.content.Context): Long = runCatching {
    val info = context.packageManager.getPackageInfo(context.packageName, 0)
    if (android.os.Build.VERSION.SDK_INT >= 28) info.longVersionCode else @Suppress("DEPRECATION") info.versionCode.toLong() // i18n-ignore: annotation
}.getOrDefault(0L)

/** The saved servers for a switcher (Settings › Environments, the task list's top bar): their labels (Servers.labels), the
 *  current one and what a pick does. */
class ServerChoice(val entries: List<Entry>, val current: String?, val onSwitch: (String) -> Unit, val onAdd: () -> Unit) {
    class Entry(val id: String, val label: String, val host: String, val name: String = "")
    val currentLabel: String? get() = entries.firstOrNull { it.id == current }?.label

    companion object {
        fun of(list: List<ServerEntry>, current: String?, onSwitch: (String) -> Unit, onAdd: () -> Unit) =
            ServerChoice(list.zip(Servers.labels(list.map { it.saved })).map { (e, l) -> Entry(e.id, l, e.shownHost, e.name) }, current, onSwitch, onAdd)
    }
}

/** One saved server: a check on the current one, a tap switches to it, the cross removes it (after asking). */
@Composable
private fun ServerRow(e: ServerChoice.Entry, current: Boolean, onSwitch: () -> Unit, onRemove: () -> Unit) {
    val p = LocalPalette.current
    Row(
        Modifier.fillMaxWidth().clickable(enabled = !current, onClick = onSwitch).padding(start = 16.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (current) Icon(Icons.Filled.Check, tr("Current"), tint = p.ink, modifier = Modifier.size(IconSize.row)) else Spacer(Modifier.size(20.dp))
        Column(Modifier.weight(1f).padding(start = 12.dp)) {
            Text(e.label, color = p.ink, fontWeight = if (current) FontWeight.SemiBold else null, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (e.label != e.host) Text(e.host, style = MaterialTheme.typography.bodySmall, color = p.inkFaint, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        IconButton(onClick = onRemove) { Icon(Icons.Filled.Close, tr("Remove {name}", "name" to e.label), tint = p.inkFaint, modifier = Modifier.size(IconSize.row)) }
    }
}

/**
 * The server's updates for Settings › Maintenance (the iPhone's CareView), in the spec's first two blocks
 * (SettingsTree.Care): the state with Update now, then Update settings (automatic updates and the channel for an admin,
 * the versions). Also the One track warning when this app is not on the server's channel. The words come from
 * ServerInfo (web/serverinfo.ts). `load` reads the state again, `send` asks for an update or a setting.
 */
class ServerUpdates(
    private val load: suspend () -> ServerState?,
    private val send: (suspend (Map<String, Any?>) -> ServerUpdate)?,
    private val scope: kotlinx.coroutines.CoroutineScope,
    /** GET /api/server-update alone, every 2 s while an update runs (null: the state every 5 s from `load`). */
    private val poll: (suspend () -> ServerUpdate)? = null,
) {
    var state by mutableStateOf<ServerState?>(null)
    var busy by mutableStateOf(false)
    var note by mutableStateOf<Note?>(null)
    var loaded by mutableStateOf(false)
    val canAsk: Boolean get() = send != null
    /** Update now's steps (web/updateprogress.ts): the feed, and since when it runs (ms). */
    var progress by mutableStateOf<UpdateFeed?>(null)
    var startedAt by mutableStateOf(0L)
    private var askedAt = 0.0
    private var before: UpdateBefore? = null
    var following by mutableStateOf(false)
        private set
    val canFollow: Boolean get() = poll != null

    /** Update now: the steps show at once; the server's answer says where it stood, then it is read every 2 s. */
    fun updateNow() = scope.launch {
        val s = send ?: return@launch
        askedAt = System.currentTimeMillis().toDouble()
        before = null
        startedAt = System.currentTimeMillis()
        progress = UpdateFeed("server", "starting")
        busy = true
        runCatching { s(mapOf("now" to true)) }
            .onSuccess { u ->
                state = (state ?: ServerState()).copy(update = u.copy(version = u.version ?: state?.update?.version))
                before = CareRules.serverBefore(u)
                busy = false
                follow()
            }
            .onFailure { busy = false; progress = UpdateFeed("server", "failed", message = it.message ?: tr("Did not work")) }
    }

    /** An update that runs without an ask from here (another device, the timer): its steps too. */
    fun followRunning() {
        if (following || poll == null) return
        askedAt = System.currentTimeMillis().toDouble()
        before = null
        startedAt = System.currentTimeMillis()
        follow()
    }

    private fun follow() {
        val p = poll ?: return
        if (following) return
        following = true
        scope.launch {
            try {
                while (true) {
                    val f = runCatching { p() }.fold(
                        { u -> state = (state ?: ServerState()).copy(update = u.copy(version = u.version ?: state?.update?.version)); CareRules.serverFeed(u, askedAt, false, before) },
                        // The service restarts during the install: unreachable for a moment.
                        { CareRules.serverFeed(null, askedAt, progress?.phase in setOf("installing", "restarting")) },
                    )
                    val over = System.currentTimeMillis() - askedAt > 30 * 60_000
                    progress = if (over && !CareRules.ended(f)) null else f
                    if (CareRules.ended(f) || over) {
                        if (f.phase != "failed") { delay(2000); if (progress == f) progress = null }
                        reload()
                        return@launch
                    }
                    delay(2000)
                }
            } finally {
                following = false
            }
        }
    }

    suspend fun reload() { load()?.let { state = it }; loaded = true }

    fun ask(body: Map<String, Any?>, done: String) = scope.launch {
        val s = send ?: return@launch
        busy = true
        val pickedChannel = body["channel"] as? String
        runCatching { s(body) }
            .onSuccess { u ->
                val merged = u.copy(
                    version = u.version ?: state?.update?.version,
                    // The server writes the channel request to disk and updates status.json asynchronously: show the picked channel right away.
                    channel = pickedChannel ?: u.channel,
                )
                state = (state ?: ServerState()).copy(update = merged)
                note = Note(true, done)
            }
            .onFailure { note = Note(false, it.message ?: tr("Did not work")) }
        busy = false
        delay(1500)
        reload()
    }
}

/** The server's updates, loaded when the page opens and followed while an update runs. null `load`: the demo. */
@Composable
fun rememberServerUpdates(load: (suspend () -> ServerState?)?, send: (suspend (Map<String, Any?>) -> ServerUpdate)?, poll: (suspend () -> ServerUpdate)? = null): ServerUpdates? {
    val scope = rememberCoroutineScope()
    val u = remember { load?.let { ServerUpdates(it, send, scope, poll) } } ?: return null
    LaunchedEffect(Unit) { u.reload() }
    val running = u.state?.update?.let { it.pending == true || it.state == "updating" || it.state == "waiting" } == true
    // An update that runs: its steps, read every 2 s (or the state every 5 s without the poll).
    LaunchedEffect(running, u.following) {
        if (running && u.canFollow) u.followRunning() else while (running && !u.canFollow) { delay(5000); u.reload() }
    }
    return u
}

/** Update now's steps, like the web's update panel (web/UpdateProgress.tsx): the steps, a progress bar, what happens now
 *  and how long it runs. "Updated" and "Up to date" go after 2 s; a failure stays until closed. */
internal fun LazyListScope.progressBlock(up: ServerUpdates, offline: Boolean) {
    val f = up.progress ?: return
    val v = CareRules.updateView(f)
    item { Head(tr("Update progress")) }
    item {
        val p = LocalPalette.current
        val color = when (v.tone) { "failed" -> p.danger; "done" -> p.live; else -> p.info }
        var now by remember { mutableStateOf(System.currentTimeMillis()) }
        LaunchedEffect(v.tone) { while (v.tone == "busy") { delay(1000); now = System.currentTimeMillis() } }
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(v.title, color = p.ink, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                if (v.tone == "busy") {
                    val sec = ((now - up.startedAt) / 1000).coerceAtLeast(0)
                    Text(String.format(java.util.Locale.ROOT, "%d:%02d", sec / 60, sec % 60), color = p.inkFaint, style = MaterialTheme.typography.bodySmall) // i18n-ignore: a time
                }
            }
            Row(Modifier.padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                v.steps.forEachIndexed { i, s ->
                    if (i > 0) Text("›", color = p.inkFaint, style = MaterialTheme.typography.labelSmall) // i18n-ignore: a mark
                    Text(s.label, style = MaterialTheme.typography.labelMedium, fontWeight = if (s.state == "now") FontWeight.SemiBold else null, color = when (s.state) { "todo" -> p.inkFaint; "now" -> color; else -> p.ink })
                }
            }
            androidx.compose.material3.LinearProgressIndicator(progress = { (v.percent / 100).toFloat() },
                color = color,
                modifier = Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 8.dp).semantics { contentDescription = tr("Update progress") },
            )
            Text(v.line, color = p.ink)
            v.detail?.takeIf { it.isNotEmpty() }?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = p.inkFaint) }
        }
    }
    if (v.tone == "failed") {
        item { SettingsRow(tr("Try again"), chevron = false, enabled = !offline && up.canAsk) { up.updateNow() } }
        item { SettingsRow(tr("Close"), chevron = false) { up.progress = null } }
    }
}

/** One track: this app is not on the server's channel (SERVER = DESKTOP = MOBILE), with the ways to fix it. */
internal fun LazyListScope.trackBlock(up: ServerUpdates, offline: Boolean) {
    val s = up.state ?: return
    val t = s.track?.takeIf { it.mismatch } ?: return
    item { Head(tr("One track")) }
    item { Plain(t.warning ?: tr("This app is not on the server's channel.")) }
    t.actions.forEach { a ->
        if (a.kind == "switch" && a.channel != null) item {
            SettingsRow(a.label, chevron = false, enabled = !up.busy && !offline && s.update?.admin == true) {
                up.ask(mapOf("channel" to a.channel), tr("Channel: {name}. The server and the desktop app follow it from the next check.", "name" to ServerInfo.channelName(a.channel)))
            }
        } else if (a.url != null) item {
            val uri = androidx.compose.ui.platform.LocalUriHandler.current
            SettingsRow(a.label) { runCatching { uri.openUri(a.url) } }
        }
    }
    item { SetFoot(if (s.update?.admin == true) tr("Server, desktop app and phone app belong on the same channel.") else tr("Server, desktop app and phone app belong on the same channel. Only an admin can switch the server and the desktop app.")) }
}

/** Updates, the first block of Maintenance (the web's updatesGroup): the state as one badge (ServerInfo.updateBadge),
 *  "Updates itself" or why it waits, a failure's message, Update now only when there is something to install
 *  (ServerInfo.updateNowLabel), then the one channel (on a server it moves the server and every paired computer,
 *  server/channelfollow.ts) and automatic updates. `fallback`: the care status's line while the server's own state is
 *  not there (a single computer answers no /api/server-update). */
internal fun LazyListScope.updatesBlock(up: ServerUpdates, offline: Boolean, fallback: String?) {
    val s = up.state
    val u = s?.update
    val v = u?.version ?: s?.version
    item { Spacer8() }
    if (s == null) {
        item { if (fallback != null) InfoRow(tr(SettingsTree.Care.UPDATES), fallback) else if (!up.loaded) SkeletonRows(2, trailing = SkeletonTrailing.VALUE) }
        return
    }
    val su = u?.takeIf { it.installed }
    val behind = su?.version?.behind?.commits
    val badge = if (su != null) ServerInfo.updateBadge(su, behind) else u?.let { ServerInfo.updateLabel(it) }
    item { InfoRow(tr(SettingsTree.Care.UPDATES), badge?.text ?: ServerInfo.behindLabel(v?.behind?.commits) ?: fallback ?: tr("Up to date")) }
    if (u == null) return
    when {
        u.state == "waiting" -> item { Plain(waitLine(u)) }
        u.state == "failed" && !u.message.isNullOrEmpty() -> item { Plain(u.message) }
        // Says that nobody has to update by hand (web: the Updates row of Settings › Maintenance).
        u.installed && u.auto != false && u.state != "failed" -> item { Plain(tr("Updates itself")) }
    }
    // The one button, only when it has something to do; a failed run's Try again already shows with its steps.
    val now = ServerInfo.updateNowLabel(su, behind)
    if (now != null && up.canAsk && up.progress?.phase != "failed") item {
        SettingsRow(
            now,
            value = if (up.busy) "…" else null, chevron = false,
            enabled = !up.busy && !offline && (up.progress?.let { CareRules.ended(it) } ?: true),
        ) { if (up.canFollow) up.updateNow() else up.ask(mapOf("now" to true), tr("Update started. Working chats resume after the restart.")) }
    }
    if (!u.installed) {
        item { SetFoot(tr("Automatic updates are not set up on this server yet. Once as root on the server: sudo /opt/taskdesk-deploy/scripts/update-server.sh. After that every update goes through Dreamshift.")) }
        return
    }
    if (u.admin == true && up.canAsk) {
        item {
            val p = LocalPalette.current
            var channelOpen by remember { mutableStateOf(false) }
            val currentChannel = ServerInfo.channelId(u.channel)
            Box {
                Column(Modifier.fillMaxWidth()) {
                    SettingsRow(tr("Channel"), value = ServerInfo.channelName(u.channel), enabled = !up.busy && !offline) { channelOpen = true }
                    Text(tr("This server and all your computers"), style = MaterialTheme.typography.bodySmall, color = p.inkFaint, modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 8.dp))
                }
                DropdownMenu(channelOpen, onDismissRequest = { channelOpen = false }, modifier = Modifier.align(Alignment.TopEnd)) {
                    ServerInfo.channels.forEach { (id, label, tip) ->
                        DropdownMenuItem(
                            text = {
                                Column {
                                    Text(label, fontWeight = if (id == currentChannel) FontWeight.SemiBold else null)
                                    Text(tip, style = MaterialTheme.typography.bodySmall, color = p.inkFaint)
                                }
                            },
                            onClick = {
                                channelOpen = false
                                if (id != currentChannel) up.ask(mapOf("channel" to id), tr("Channel: {channel}. The server and all your computers follow it from the next check (never back to an older version)", "channel" to label))
                            },
                        )
                    }
                }
            }
        }
        item {
            SwitchRow(tr("Update automatically"), null, u.auto != false, !up.busy && !offline) { on ->
                up.ask(mapOf("auto" to on), if (on) tr("Automatic updates on") else tr("Automatic updates paused (Update now still works)"))
            }
        }
        item {
            SetFoot(
                tr("Checks every 5 minutes and installs a new version by itself. While chats work, a restart waits: at most one every 15 minutes") + ". " +
                    (ServerInfo.channels.firstOrNull { it.first == ServerInfo.channelId(u.channel) }?.third ?: ""),
            )
        }
    } else {
        // Read-only for everyone else: the channel and whether it updates by itself, and who sets it.
        item {
            val p = LocalPalette.current
            Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(tr("Channel"), color = p.ink, modifier = Modifier.padding(end = 12.dp))
                    Text(
                        ServerInfo.channelName(u.channel) + " · " + (if (u.auto == false) tr("Paused") else tr("Automatic")), // i18n-ignore: a product name and translated words
                        style = MaterialTheme.typography.bodySmall, color = p.inkFaint, modifier = Modifier.weight(1f), textAlign = androidx.compose.ui.text.style.TextAlign.End,
                    )
                }
                Text(
                    u.admins?.takeIf { it.isNotEmpty() }?.let { tr("Set by {names} for this server and all computers", "names" to it.joinToString(", ")) }
                        ?: tr("An admin of this server sets it for this server and all computers"),
                    style = MaterialTheme.typography.bodySmall, color = p.inkFaint,
                )
            }
        }
    }
}

/** Update settings: the versions of the server and this app (the channel and automatic updates are in Updates above). */
internal fun LazyListScope.updateSettingsBlock(up: ServerUpdates, offline: Boolean) {
    val s = up.state ?: return
    val u = s.update
    val v = u?.version ?: s.version
    if (v?.commit == null) return
    item { Head(tr(SettingsTree.Care.UPDATE_SETTINGS)) }
    item { InfoRow(tr("Running"), (ServerInfo.serverVersion(v.version, v.commit) ?: v.commit.take(7)) + (v.at?.let { " · " + DateFormat.getDateInstance(DateFormat.MEDIUM, dev.taskdesk.mobile.I18n.locale).format(Date(it.toLong())) } ?: "")) }
    item { appVersionLabel(androidx.compose.ui.platform.LocalContext.current)?.let { a -> InfoRow(tr("This app"), a) } }
    // A server without the update timer: no channel row in Updates, so its channel shows here.
    if (u?.installed != true) item { InfoRow(tr("Channel"), ServerInfo.channelName(u?.channel ?: v.channel)) }
}

/**
 * Server security in Settings › Maintenance, after Update settings (docs/server-security.md; the web's and the iPhone's
 * block): GET /api/server-security, admins only: a 403 (not an admin) or a 404 (a server without it) leaves the block
 * out. A change is the person's own click: POST /api/server-security/settings answers with the new state. Words from
 * SecurityRules.
 */
class ServerSecurityBlock internal constructor(private val call: SettingsCall, private val scope: kotlinx.coroutines.CoroutineScope) {
    var status by mutableStateOf<ServerSecurity?>(null)
    var hidden by mutableStateOf(false)
    var failed by mutableStateOf<String?>(null)
    var busy by mutableStateOf(false)
    var note by mutableStateOf<Note?>(null)

    suspend fun reload() {
        runCatching { call.read<ServerSecurity>("/api/server-security") }
            .onSuccess { status = it; failed = null; hidden = false }
            .onFailure { e -> if ((e as? ApiException)?.code in setOf(403, 404)) hidden = true else if (status == null) failed = e.message ?: tr("Could not load") }
    }

    fun set(body: Map<String, Any?>, done: String) = scope.launch {
        busy = true
        runCatching { call.send<ServerSecurity>("/api/server-security/settings", body) }
            .onSuccess { status = it; note = Note(true, done) }
            .onFailure { note = Note(false, it.message ?: tr("Did not work")) }
        busy = false
    }
}

/** Server security's state, loaded when the page opens and read again every minute while it is open. null `call`: the
 *  demo or a single computer. */
@Composable
fun rememberServerSecurity(call: SettingsCall?, isServer: Boolean): ServerSecurityBlock? {
    val scope = rememberCoroutineScope()
    if (call == null || !isServer) return null
    val b = remember { ServerSecurityBlock(call, scope) }
    LaunchedEffect(b) { while (true) { b.reload(); delay(60_000) } }
    return b
}

/** One choice of Server security's three: a radio row. */
@Composable
private fun ModeRow(label: String, on: Boolean, enabled: Boolean, onPick: () -> Unit) {
    val p = LocalPalette.current
    Row(
        Modifier.fillMaxWidth().selectable(selected = on, enabled = enabled, role = Role.RadioButton, onClick = onPick).padding(horizontal = 8.dp, vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(selected = on, onClick = null, enabled = enabled, modifier = Modifier.padding(8.dp))
        Text(label, color = if (enabled) p.ink else p.inkFaint)
    }
}

/** A line with a small second line under it (a finding, an action, a waiting update). */
@Composable
private fun TwoLines(title: String, sub: String?, titleColor: androidx.compose.ui.graphics.Color? = null) {
    val p = LocalPalette.current
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
        Text(title, color = titleColor ?: p.ink)
        if (!sub.isNullOrEmpty()) Text(sub, style = MaterialTheme.typography.bodySmall, color = p.inkFaint)
    }
}

/** Server security: the status, the three choices, the no-guarantee line, and while it is on the last scan, the findings
 *  that need action, the updates that wait, the last actions, its settings and the bot's chat. */
internal fun LazyListScope.securityBlock(b: ServerSecurityBlock, offline: Boolean, openTask: (String) -> Unit) {
    if (b.hidden) return
    val st = b.status
    item { Head(tr(SecurityRules.TITLE)) }
    b.note?.let { n -> item { NoteRow(n) } }
    if (st == null) {
        item { b.failed?.let { Plain(it) } ?: SkeletonRows(2, trailing = SkeletonTrailing.VALUE) }
        return
    }
    val g = st.guard
    if (g == null || !g.installed) {
        item { Plain(tr("Comes with the next server update")) }
        return
    }
    val s = g.settings
    val can = !b.busy && !offline
    item { InfoRow(tr("Status"), SecurityRules.status(g)) }
    item { Head(tr("Who takes care of it")) }
    SecurityRules.modes.forEach { (mode, label) ->
        item(key = "sec-mode-$mode") {
            ModeRow(tr(label), s.mode == mode, can) {
                if (s.mode != mode) b.set(mapOf("mode" to mode), tr("Server security: {choice}", "choice" to tr(label)))
            }
        }
    }
    item { SetFoot(tr(SecurityRules.NO_GUARANTEE)) }
    if (s.mode == "off") return

    // The last scan, its errors and the findings that need action.
    item { Head(tr("Last scan")) }
    item { Plain(SecurityRules.scanLine(g.scan)) }
    g.scan?.errors.orEmpty().forEachIndexed { i, e -> item(key = "sec-err-$i") { TwoLines(e, null, LocalPalette.current.danger) } }
    SecurityRules.actFindings(g.scan).forEach { f ->
        item(key = "sec-f-" + f.id) {
            TwoLines(SecurityRules.findingTitle(f), listOf(SecurityRules.findingWhere(f), f.why).filter { it.isNotEmpty() }.joinToString(" · "))
        }
    }
    SecurityRules.waitingLine(g.updates)?.let { line ->
        item { Plain(line) }
        SecurityRules.waitingRows(g.updates).forEachIndexed { i, r -> item(key = "sec-w-$i") { TwoLines(r, null) } }
    }

    val actions = SecurityRules.lastActions(g)
    if (actions.isNotEmpty()) {
        item { Head(tr("Last actions")) }
        actions.forEach { a ->
            item(key = "sec-a-" + a.id) {
                TwoLines(a.message, SecurityRules.actionState(a) + " · " + ago(a.at.toLong()))
            }
        }
    }

    // Its settings.
    item { Head(tr("Server security settings")) }
    item {
        val p = LocalPalette.current
        var open by remember { mutableStateOf(false) }
        Box {
            SettingsRow(tr("Safety delay for updates"), value = SecurityRules.delayLabel(s.delayDays), enabled = can) { open = true }
            DropdownMenu(open, onDismissRequest = { open = false }, modifier = Modifier.align(Alignment.TopEnd)) {
                SecurityRules.delays.forEach { d ->
                    DropdownMenuItem(
                        text = { Text(SecurityRules.delayLabel(d), fontWeight = if (d == s.delayDays) FontWeight.SemiBold else null, color = p.ink) },
                        onClick = {
                            open = false
                            if (d != s.delayDays) b.set(mapOf("delayDays" to d), tr("Safety delay: {delay}", "delay" to SecurityRules.delayLabel(d)))
                        },
                    )
                }
            }
        }
    }
    item {
        SwitchRow(tr("Act at once on known exploited vulnerabilities the internet reaches"), null, s.emergency, can) { on ->
            b.set(mapOf("emergency" to on), if (on) tr("Emergency actions on") else tr("Emergency actions off"))
        }
    }
    item {
        var edit by remember { mutableStateOf(false) }
        var window by remember { mutableStateOf(s.rebootWindow) }
        SettingsRow(tr("Reboot window"), value = s.rebootWindow, enabled = can) {
            window = s.rebootWindow
            edit = true
        }
        if (edit) AlertDialog(
            onDismissRequest = { edit = false },
            title = { Text(tr("Reboot window")) },
            text = { OutlinedTextField(value = window, onValueChange = { window = it }, singleLine = true, label = { Text("HH:MM-HH:MM") }) }, // i18n-ignore
            confirmButton = { TextButton(onClick = { edit = false; b.set(mapOf("rebootWindow" to window), tr("Reboot window")) }) { Text(tr("Save")) } },
            dismissButton = { TextButton(onClick = { edit = false }) { Text(tr("Cancel")) } },
        )
    }
    item {
        if (SecurityRules.paused(s)) SettingsRow(tr("Resume"), value = SecurityRules.status(g), chevron = false, enabled = can) { b.set(mapOf("pauseHours" to 0), tr("Server security resumed")) }
        else {
            SettingsRow(tr("Pause for 24 hours"), chevron = false, enabled = can) { b.set(mapOf("pauseHours" to 24), tr("Pause for 24 hours")) }
            SettingsRow(tr("Pause for 7 days"), chevron = false, enabled = can) { b.set(mapOf("pauseHours" to 168), tr("Pause for 7 days")) }
        }
    }
    item { SetFoot(tr("Updates that are not Ubuntu security fixes wait the safety delay. Reboots happen only in the reboot window, server time. A pause stops reboots and actions.")) }
    g.bot?.taskId?.let { id ->
        item { SettingsRow(tr("Open the Server Security bot")) { openTask(id) } }
    }
}

/**
 * The network blocks at the end of Settings › Environments (DevicesScreen; the web's NetworkPage in web/Network.tsx, the
 * iPhone's NetworkSections), in the groups of web/settings.cases.json (SettingsTree.Places): the Dreamshift network (a
 * one-time code for another phone, a QR code, or a computer, text to paste into the desktop app; only the person makes a
 * code; the code shows right below), the Connection (the server this phone is connected to: address, the saved servers
 * to switch, add or remove (web/servers.ts), how it is reached, Disconnect: the current one is removed, the next saved
 * one takes over) and Shared links under Advanced, folded like the web's. In the demo only Leave the demo.
 * The state lives here (`rememberNetworkBlocks`), so a code survives scrolling; `networkBlocks` puts the items into the
 * page's list and `NetworkDialogs` shows its questions.
 */
class NetworkBlocks internal constructor(private val api: Api, private val scope: kotlinx.coroutines.CoroutineScope) {
    /** The server's own word (GET /api/version): a shared server, not a single computer; null: not known yet. */
    var isServerNow by mutableStateOf<Boolean?>(null)
    var disconnecting by mutableStateOf(false)
    var removing by mutableStateOf<ServerChoice.Entry?>(null)
    var mesh by mutableStateOf<MeshPage?>(null)
    internal var join by mutableStateOf<MeshJoinCode?>(null)
    var error by mutableStateOf<String?>(null)
    var busy by mutableStateOf(false)
    var copied by mutableStateOf(false)
    /** Advanced (Shared links): folded, like the web's. */
    var advanced by mutableStateOf(false)
    /** Add computer (AddComputer.kt): the scanner for the computer's QR code is open; a new round restarts the camera. */
    var scanning by mutableStateOf(false)
    var scanRound by mutableStateOf(0)
    /** A scanned computer code waiting for Add or Cancel (AddComputerDialog). */
    var claim by mutableStateOf<dev.taskdesk.mobile.AddComputer?>(null)
    /** A claim went out: "Sent. Confirm on the computer to finish." */
    var claimSent by mutableStateOf(false)

    suspend fun sendClaim(add: dev.taskdesk.mobile.AddComputer) = sendAddComputer(api, add)

    /** After Add: the camera closes, and the device list is read again a few times while the person confirms there. */
    fun claimDone() {
        claim = null; scanning = false; claimSent = true
        scope.launch { repeat(6) { delay(5000); loadMesh() } }
    }

    /** Cancel: the question closes and the camera reads again (the same code too). */
    fun claimCancel() { claim = null; scanRound++ }

    /** Add › Add computer: the scanner first (no paste code is made until the person asks for one). */
    fun scanComputer() { join = null; copied = false; error = null; claimSent = false; claim = null; scanRound++; scanning = true }

    /** "Get a code to paste instead": the scanner closes and the old desktop invite code is made. */
    fun pasteInstead() { scanning = false; claimSent = false; add("desktop") }

    suspend fun loadMesh() { runCatching { api.mesh() }.onSuccess { mesh = it; error = null }.onFailure { error = it.message } }

    fun add(kind: String) = scope.launch {
        busy = true
        runCatching { api.meshJoin(kind) }
            .onSuccess { join = MeshJoinCode(kind, it.code, runCatching { java.time.Instant.parse(it.expires) }.getOrNull()); copied = false; error = null; scanning = false; claimSent = false }
            .onFailure { error = it.message }
        busy = false
    }
}

/** The network blocks' state for this pairing: loads the server's kind and the Dreamshift network, and while a code is
 *  shown reads the network again (a new device shows up on Environments once it joined; the code stays until Done). */
@Composable
fun rememberNetworkBlocks(api: Api, pairing: Pairing): NetworkBlocks {
    val scope = rememberCoroutineScope()
    val b = remember(pairing.host, pairing.port) { NetworkBlocks(api, scope) }
    LaunchedEffect(b) {
        if (pairing.isDemo) return@LaunchedEffect
        launch { b.isServerNow = runCatching { api.version() }.getOrNull()?.let { it.mode != "mac" } }
        launch { b.loadMesh() }
    }
    LaunchedEffect(b.join) { while (b.join != null) { delay(4000); b.loadMesh() } }
    return b
}

/** The invite from the Add menu, shown above the map while it is active. */
internal fun LazyListScope.networkInvite(b: NetworkBlocks) {
    // The code (or an error) right below the buttons, where the tap was.
    b.error?.let { e -> item { Text(e, color = LocalPalette.current.danger, modifier = Modifier.padding(16.dp)) } }
    // Add computer: the scanner for the desktop app's QR code ("Connect from my phone"), and the line after a sent code.
    if (b.scanning || b.claimSent) item(key = "scan-computer") { ScanComputerCode(b) }
    b.join?.let { j ->
        val forPhone = j.kind == "phone"
        item { Head(if (forPhone) tr("Scan it with the other phone's Dreamshift app") else tr("Paste it into the desktop app on the computer")) }
        item {
            val clipboard = androidx.compose.ui.platform.LocalClipboardManager.current
            val ctx = androidx.compose.ui.platform.LocalContext.current
            Panel {
                if (forPhone) {
                    val qr = remember(j.code) { qrBitmap(j.code) }
                    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                        Image(qr.asImageBitmap(), tr("Invite link for the Dreamshift network"), Modifier.size(240.dp), filterQuality = FilterQuality.None)
                    }
                } else {
                    Text(j.code, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, maxLines = 4)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = { clipboard.setText(AnnotatedString(j.code)); b.copied = true }, modifier = Modifier.weight(1f)) { Text(if (b.copied) tr("Copied") else tr("Copy the code")) }
                        OutlinedButton(onClick = {
                            val send = android.content.Intent(android.content.Intent.ACTION_SEND).setType("text/plain").putExtra(android.content.Intent.EXTRA_TEXT, j.code)
                            ctx.startActivity(android.content.Intent.createChooser(send, tr("Send it to the computer")))
                        }) { Text(tr("Send")) }
                    }
                }
                TextButton(onClick = { b.join = null; b.copied = false; b.scanning = false; b.claimSent = false }) { Text(tr("Done")) }
            }
        }
        item {
            val until = j.expires?.let { java.time.format.DateTimeFormatter.ofPattern("HH:mm").withZone(java.time.ZoneId.systemDefault()).format(it) }
            Foot((if (until != null) tr("Valid once, until {time}. Keep it private: whoever uses it acts as you.", "time" to until) else tr("Valid once. Keep it private: whoever uses it acts as you.")) + if (j.kind == "phone") "" else " " + tr("On the computer: the desktop app's start page, or its menu File › Server › Add Server…"))
        }
    }

}

internal fun LazyListScope.networkAdvanced(b: NetworkBlocks, api: Api, pairing: Pairing, onDisconnect: () -> Unit) {
    if (pairing.isDemo) {
        item { SettingsRow(tr("Leave the demo"), danger = true, chevron = false, onClick = onDisconnect) }
        return
    }

    // Advanced: Shared links, folded like the web's (CarePage's fold).
    item {
        Row(Modifier.fillMaxWidth().clickable { b.advanced = !b.advanced }.padding(start = 16.dp, top = 24.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(tr("Advanced"), style = MaterialTheme.typography.labelLarge, color = LocalPalette.current.inkFaint)
            Disclosure(b.advanced, Modifier.padding(start = 6.dp))
        }
    }
    if (b.advanced) sharedLinksBlock(api)
    item { Spacer8() }
    item { SettingsRow(tr("Disconnect"), danger = true, chevron = false, onClick = { b.disconnecting = true }) }
}

/** The network blocks' questions: remove a saved server, disconnect from the current one. */
@Composable
internal fun NetworkDialogs(b: NetworkBlocks, me: Me?, onDisconnect: () -> Unit, servers: ServerChoice?, onRemove: (String) -> Unit) {
    val p = LocalPalette.current
    val isServer = b.isServerNow ?: (me?.multiplayer == true)
    AddComputerDialog(b.claim, send = { b.sendClaim(it) }, onCancel = { b.claimCancel() }, onSent = { b.claimDone() })
    b.removing?.let { e ->
        val last = (servers?.entries?.size ?: 1) <= 1
        AlertDialog(
            onDismissRequest = { b.removing = null },
            title = { Text(tr("Remove {name}?", "name" to e.label)) },
            text = {
                Text(
                    if (last) tr("Your chats stay on the server. This phone forgets it and shows the connect screen; connect again any time.")
                    else if (e.id == servers?.current) tr("Your chats stay on the server. This phone forgets it and switches to the next server in the list.")
                    else tr("Your chats stay on the server. This phone forgets it; connect again any time."),
                )
            },
            confirmButton = { TextButton(onClick = { b.removing = null; if (last) onDisconnect() else onRemove(e.id) }) { Text(tr("Remove"), color = p.danger) } },
            dismissButton = { TextButton(onClick = { b.removing = null }) { Text(tr("Cancel")) } },
        )
    }

    if (b.disconnecting) AlertDialog(
        onDismissRequest = { b.disconnecting = false },
        title = { Text(if (isServer) tr("Disconnect from the server?") else tr("Disconnect from Dreamshift?")) },
        text = { Text(if (isServer) tr("Your chats stay on the server. Connect this phone again, or to another server, any time.") else tr("Your chats stay in Dreamshift. Connect this phone again, or to another server, any time.")) },
        confirmButton = { TextButton(onClick = { b.disconnecting = false; onDisconnect() }) { Text(tr("Disconnect"), color = p.danger) } },
        dismissButton = { TextButton(onClick = { b.disconnecting = false }) { Text(tr("Cancel")) } },
    )
}

/** A one-time code of the Dreamshift network on screen: for a phone (a QR code) or a computer (text), until when. */
internal data class MeshJoinCode(val kind: String, val code: String, val expires: java.time.Instant?)

private fun waitLine(u: ServerUpdate): String {
    var s = u.working?.let { plural("1 chat works", "{n} chats work", it) } ?: tr("Waits for no chat working")
    u.waitUntil?.let { s += ", " + tr("by {time} at the latest", "time" to DateFormat.getTimeInstance(DateFormat.SHORT, dev.taskdesk.mobile.I18n.locale).format(Date(it.toLong()))) }
    return s
}
