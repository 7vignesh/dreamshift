package dev.taskdesk.mobile.ui

import android.provider.OpenableColumns
import android.util.Base64
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.taskdesk.mobile.SettingsTree
import dev.taskdesk.mobile.api.Api
import dev.taskdesk.mobile.api.json
import dev.taskdesk.mobile.plural
import dev.taskdesk.mobile.tr
import dev.taskdesk.mobile.vault.Note
import dev.taskdesk.mobile.vault.VaultModel
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

// Rows of Settings pages that read and save as the web does (web/settings.cases.json marks them on "android"):
// Environments › Where new tasks run, Agent browser › Your Chrome, Your computer › Import from your computer; Passwords
// and keys' New vault, Import, Your devices and Copy a connected vault in; Environments › Shared links. Each uses the web's own
// calls (web/api.ts).

// ---- Environments › Where new tasks run ----

/** The choices of "Use my computer for chats" (the web's USE_MAC in web/Mac.tsx), English keys. */
private val USE_MAC = listOf("off" to "Off", "busy" to "When the server is busy", "prefer" to "Prefer my computer") // i18n-ignore: translated where shown

/** The person's own settings (GET /api/settings/personal), read once for a row; a change saves one key, as the web. */
@Composable
private fun rememberPersonalJson(call: SettingsCall): Pair<JsonObject?, (String, Any?) -> Unit> {
    val scope = rememberCoroutineScope()
    var s by remember { mutableStateOf<JsonObject?>(null) }
    var failed by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) { s = runCatching { json.parseToJsonElement(call("/api/settings/personal", "GET", null)).jsonObject }.getOrNull() }
    failed?.let { Text(it, color = LocalPalette.current.danger, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 16.dp)) }
    return s to { key, value ->
        scope.launch {
            runCatching { json.parseToJsonElement(call("/api/settings/personal", "POST", mapOf(key to value))).jsonObject }
                .onSuccess { s = it; failed = null }.onFailure { failed = it.message ?: tr("Failed.") }
        }
    }
}

/**
 * Use my computer for tasks and Tasks on my computer at once: the person's own settings (useMac, macTasks) through
 * /api/settings/personal, as the web saves them. `windowsOnly`: every paired computer is a Windows PC, where placement
 * does not send tasks (the web hides the rows too).
 */
@Composable
internal fun PlacementRows(call: SettingsCall, windowsOnly: Boolean) {
    if (windowsOnly) return
    val p = LocalPalette.current
    val P = SettingsTree.Places
    Column {
        val (s, save) = rememberPersonalJson(call)
        val o = s ?: return@Column
        val useMac = o["useMac"]?.jsonPrimitive?.contentOrNull ?: "off"
        val tasks = o["macTasks"]?.jsonPrimitive?.intOrNull
        val limitless = o["macTasks"] != null && tasks == null && o["macTasks"].toString() == "null"
        var open by remember { mutableStateOf(false) }
        Box {
            SettingsRow(tr(P.USE_MAC), value = tr(USE_MAC.firstOrNull { it.first == useMac }?.second ?: "Off"), onClick = { open = true }, chevron = false) // i18n-ignore: "Off" is translated by tr()
            DropdownMenu(open, { open = false }, modifier = Modifier.align(Alignment.TopEnd)) {
                USE_MAC.forEach { (id, label) ->
                    DropdownMenuItem(text = { Text(tr(label), fontWeight = if (id == useMac) FontWeight.SemiBold else null) }, onClick = { open = false; if (id != useMac) save("useMac", id) })
                }
            }
        }
        Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 4.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(tr(P.TASKS_AT_ONCE), color = p.ink, modifier = Modifier.weight(1f))
            if (limitless) TextButton(onClick = { save("macTasks", 3) }) { Text(tr("No limit")) }
            else {
                val n = tasks ?: 3
                TextButton(onClick = { save("macTasks", n - 1) }, enabled = n > 1) { Text("−") } // i18n-ignore: a sign
                Text("$n", color = p.ink, fontWeight = FontWeight.SemiBold)
                TextButton(onClick = { save("macTasks", n + 1) }, enabled = n < 999) { Text("+") } // i18n-ignore: a sign
                TextButton(onClick = { save("macTasks", null) }) { Text(tr("No limit")) }
            }
        }
    }
}

// ---- Agent browser › Your Chrome ----

/** Retry failed browser steps on my computer: the person's own `captchaOnComputer` (on by default), as the web saves it. */
@Composable
internal fun RetryOnComputerRow(call: SettingsCall, offline: Boolean) {
    val p = LocalPalette.current
    Column {
        val (s, save) = rememberPersonalJson(call)
        val o = s ?: return@Column
        val retry = o["captchaOnComputer"]?.jsonPrimitive?.booleanOrNull ?: true
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(tr(SettingsTree.Browser.RETRY_ON_COMPUTER), color = p.ink, modifier = Modifier.weight(1f).padding(end = 12.dp))
            Switch(retry, { save("captchaOnComputer", it) }, enabled = !offline, colors = tdSwitchColors())
        }
    }
}

/** Settings › App › Agents may use the clipboard: the person's own `clipboard` (on by default, server/clipboard.ts), read
 *  from /api/settings/personal and changed through POST /api/settings/clipboard, the route the web uses (agents get 403
 *  there). Moves at once, back with the server's words when the call fails. Hidden on a server that does not send it. */
@Composable
internal fun ClipboardRow(call: SettingsCall, offline: Boolean) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    var on by remember { mutableStateOf<Boolean?>(null) }
    var failed by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) {
        on = runCatching { json.parseToJsonElement(call("/api/settings/personal", "GET", null)).jsonObject["clipboard"]?.jsonPrimitive?.booleanOrNull }.getOrNull()
    }
    val now = on ?: return
    Column {
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(tr(SettingsTree.App.CLIPBOARD), color = p.ink, modifier = Modifier.weight(1f).padding(end = 12.dp))
            Switch(now, { next ->
                on = next; failed = null
                scope.launch {
                    runCatching { json.parseToJsonElement(call("/api/settings/clipboard", "POST", mapOf("on" to next))).jsonObject["clipboard"]?.jsonPrimitive?.booleanOrNull }
                        .onSuccess { on = it ?: next }.onFailure { on = now; failed = it.message ?: tr("Failed.") }
                }
            }, enabled = !offline, colors = tdSwitchColors())
        }
        failed?.let { Text(it, color = p.danger, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 16.dp)) }
    }
}

/** Your Chrome (server/chromebridge.ts, the web's ChromeBridgeRow): its state and the tabs agents hold (In use); while it
 *  is not connected Connect (a one-time code to paste into the extension on the computer) and Developer install on the
 *  paired computer; while it is connected Update & reload extension (on the computer), Reload extension and Disconnect
 *  Chrome, which asks first. Open on my computer is the web's Add to Chrome: the extension's Chrome Web Store page opens
 *  in Chrome on the paired computer, where its own Add to Chrome installs it. The .zip download stays on the computer's
 *  app: it is a file to unpack there (Developer install on your computer writes the same files from here). */
@Composable
internal fun ChromeRow(call: SettingsCall, onNote: (Note) -> Unit) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    val clipboard = LocalClipboardManager.current
    var st by remember { mutableStateOf<JsonObject?>(null) }
    var busy by remember { mutableStateOf(false) }
    var confirmDisconnect by remember { mutableStateOf(false) }
    // The connect code made last, and after a Developer install the folder on the computer and whether Chrome opened.
    var pasteCode by remember { mutableStateOf<String?>(null) }
    var steps by remember { mutableStateOf<JsonObject?>(null) }
    var copied by remember { mutableStateOf(false) }
    suspend fun load() { st = runCatching { json.parseToJsonElement(call("/api/chromebridge", "GET", null)).jsonObject }.getOrNull() }
    LaunchedEffect(Unit) { load() }
    val o = st ?: return
    val connected = o["connected"]?.jsonPrimitive?.booleanOrNull == true
    val online = o["macOnline"]?.jsonPrimitive?.booleanOrNull == true
    val tabs = o["tabCount"]?.jsonPrimitive?.intOrNull
    val claims = runCatching { o["claims"]?.jsonArray?.map { it.jsonObject } }.getOrNull().orEmpty()
    val storeUrl = o["storeUrl"]?.jsonPrimitive?.contentOrNull.orEmpty()
    // The default paired computer, where Open on my computer opens the store page (null: none paired).
    val pc = runCatching { o["computer"]?.jsonObject }.getOrNull()
    val pcName = pc?.get("name")?.jsonPrimitive?.contentOrNull.orEmpty()
    val pcOnline = pc?.get("online")?.jsonPrimitive?.booleanOrNull == true
    fun act(work: suspend () -> Unit) = scope.launch {
        busy = true
        runCatching { work() }.onFailure { onNote(Note(false, it.message ?: tr("Failed."))) }
        load(); busy = false
    }
    fun reload() = act {
        val ok = json.parseToJsonElement(call("/api/chromebridge/reload", "POST", emptyMap())).jsonObject["ok"]?.jsonPrimitive?.booleanOrNull == true
        onNote(Note(ok, tr(if (ok) "Reload sent to Chrome." else "Chrome extension is not connected.")))
    }
    fun disconnect() = act {
        call("/api/chromebridge/rotate", "POST", emptyMap())
        pasteCode = null; steps = null
        onNote(Note(true, tr("Disconnected and rotated the token. Click Connect to link again.")))
    }
    fun connectCode() = act {
        pasteCode = json.parseToJsonElement(call("/api/chromebridge/code", "POST", emptyMap())).jsonObject["pasteCode"]?.jsonPrimitive?.contentOrNull
        steps = null
    }
    fun openStore() = act {
        val r = json.parseToJsonElement(call("/api/chromebridge/open-store", "POST", emptyMap())).jsonObject
        val name = r["computer"]?.jsonPrimitive?.contentOrNull ?: pcName
        val inChrome = r["openedChrome"]?.jsonPrimitive?.booleanOrNull != false
        onNote(Note(true, if (inChrome) tr("Opened in Chrome on {name}.", "name" to name) else tr("Chrome was not found on {name}. Opened in its default browser.", "name" to name)))
    }
    fun install() = act {
        val r = json.parseToJsonElement(call("/api/chromebridge/install", "POST", emptyMap())).jsonObject
        if (r["reloaded"]?.jsonPrimitive?.booleanOrNull == true) onNote(Note(true, tr("Extension updated and reloaded in Chrome.")))
        else { steps = r; pasteCode = null }
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(tr(SettingsTree.Browser.YOUR_CHROME), color = p.ink, modifier = Modifier.weight(1f))
            val state = if (connected) listOfNotNull(
                tr("Connected"),
                tabs?.let { plural("{n} tab", "{n} tabs", it) },
                claims.size.takeIf { it > 0 }?.let { tr("{n} in use", "n" to it) },
            ).joinToString(" · ") else tr("Not connected")
            Text(state, style = MaterialTheme.typography.bodySmall, color = if (connected) p.live else p.inkMuted)
        }
        if (connected && claims.isNotEmpty()) {
            val list = claims.joinToString(" · ") { c ->
                val label = c["label"]?.jsonPrimitive?.contentOrNull ?: tr("agent #{id}", "id" to (c["cid"]?.jsonPrimitive?.contentOrNull ?: ""))
                val title = c["title"]?.jsonPrimitive?.contentOrNull
                if (title.isNullOrEmpty()) label else "$label ($title)"
            }
            Text(tr("In use: {list}", "list" to list), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
        }
        if (connected) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (online) TextButton(onClick = { install() }, enabled = !busy) { Text(tr("Update & reload extension")) }
                TextButton(onClick = { reload() }, enabled = !busy) { Text(tr("Reload extension")) }
            }
            TextButton(onClick = { confirmDisconnect = true }, enabled = !busy) { Text(tr("Disconnect Chrome"), color = p.danger) }
        } else {
            Text(tr("Lets agents see and drive your real Chrome tabs in the background through browser_mac (several agents at once, per-tab claims, never steals focus)."), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
            if (storeUrl.isNotEmpty()) {
                OutlinedButton(onClick = { openStore() }, enabled = !busy && pcOnline) { Text(tr("Open on my computer")) }
                Text(
                    when {
                        pc == null -> tr("No computer paired.")
                        !pcOnline -> tr("{name} is offline.", "name" to pcName)
                        else -> tr("Opens the extension in the Chrome Web Store, in Chrome on {name}. Add to Chrome there installs it.", "name" to pcName)
                    },
                    style = MaterialTheme.typography.bodySmall, color = p.inkMuted,
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = { connectCode() }, enabled = !busy) { Text(tr("Connect")) }
                if (online) TextButton(onClick = { install() }, enabled = !busy) { Text(tr("Developer install on your computer")) }
            }
            pasteCode?.let { code ->
                Text(
                    tr(if (storeUrl.isEmpty()) "Install the Dreamshift extension, click its button in Chrome's toolbar and paste this code (valid 10 minutes, once):" else "Click the Dreamshift button in Chrome's toolbar and paste this code (valid 10 minutes, once):"),
                    style = MaterialTheme.typography.bodySmall, color = p.ink,
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(code, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = p.ink, maxLines = 3, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    TextButton(onClick = {
                        clipboard.setText(AnnotatedString(code))
                        copied = true
                        scope.launch { kotlinx.coroutines.delay(1800); copied = false }
                    }) { Text(tr(if (copied) "Copied" else "Copy connect code")) }
                }
            }
            steps?.let { s ->
                val opened = s["openedChrome"]?.jsonPrimitive?.booleanOrNull == true
                Text(
                    tr(if (opened) "Extension ready. In the Chrome window that opened: 1) switch on Developer mode (top right), 2) drag the chrome-extension folder from Finder onto the page (or click Load unpacked)." else "Extension files written. Open chrome://extensions in Chrome, switch on Developer mode (top right), and click Load unpacked on:"),
                    style = MaterialTheme.typography.bodySmall, color = p.ink,
                )
                val dir = s["dir"]?.jsonPrimitive?.contentOrNull
                if (!opened && dir != null) Text(dir, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = p.inkMuted)
            }
        }
    }
    if (confirmDisconnect) {
        AlertDialog(
            onDismissRequest = { confirmDisconnect = false },
            title = { Text(tr("Disconnect Chrome")) },
            text = { Text(tr("Agents can no longer use your Chrome. Connect it again with Connect.")) },
            confirmButton = { TextButton(onClick = { confirmDisconnect = false; disconnect() }) { Text(tr("Disconnect Chrome"), color = p.danger) } },
            dismissButton = { TextButton(onClick = { confirmDisconnect = false }) { Text(tr("Cancel")) } },
        )
    }
}

/** GET /api/macbrowser (server/macbrowser.ts macBrowserStatus): the Dreamshift Chrome on the person's computer. */
@Serializable private data class MacBrowserInfo(val running: Boolean = false, val server: String? = null, val ssh: String? = null, val appServer: Boolean? = null, val share: Share = Share()) {
    @Serializable data class Share(val on: Boolean = false, val until: Double? = null, val error: String? = null)
}
@Serializable private data class MacBrowserSites(val sites: List<Site> = emptyList()) {
    @Serializable data class Site(val site: String = "", val cookies: Int = 0, val blocked: String? = null)
}
@Serializable private data class MacBrowserPreview(val blocked: String? = null, val cookies: List<Cookie> = emptyList()) {
    @Serializable data class Cookie(val name: String = "")
}
@Serializable private data class MacBrowserSent(val site: String = "", val cookies: Int = 0, val check: Check? = null) {
    @Serializable data class Check(val signedOut: Boolean = false)
}

/** Dreamshift Chrome (the web's MacBrowserDialog): a Chrome profile of its own on the person's computer. Open it there,
 *  send one site's login to the server, share it with the server's agents. Every call runs on that computer (on a
 *  server over the computer channel, macchannel.ts macBrowserOnMac); signing in happens in that Chrome on the computer,
 *  and its server and SSH addresses are set there too, so this page says so instead of offering them. */
@Composable
internal fun DreamshiftChromeRows(call: SettingsCall, offline: Boolean) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    var st by remember { mutableStateOf<MacBrowserInfo?>(null) }
    var sites by remember { mutableStateOf<List<MacBrowserSites.Site>>(emptyList()) }
    var site by remember { mutableStateOf("") }
    var names by remember { mutableStateOf<List<String>?>(null) }
    var busy by remember { mutableStateOf(false) }
    var opened by remember { mutableStateOf(false) }
    var note by remember { mutableStateOf<Note?>(null) }
    suspend fun loadSites() { sites = runCatching { json.decodeFromString<MacBrowserSites>(call("/api/macbrowser/sites", "GET", null)).sites }.getOrDefault(emptyList()) }
    suspend fun load() {
        runCatching { json.decodeFromString<MacBrowserInfo>(call("/api/macbrowser", "GET", null)) }
            .onSuccess { st = it; if (it.running) loadSites() }
            .onFailure { note = Note(false, it.message ?: tr("Failed.")) }
    }
    LaunchedEffect(Unit) { load() }
    LaunchedEffect(site) {
        names = null
        val s = site.trim()
        if (s.isEmpty()) return@LaunchedEffect
        kotlinx.coroutines.delay(300)
        names = runCatching { json.decodeFromString<MacBrowserPreview>(call("/api/macbrowser/preview?site=" + java.net.URLEncoder.encode(s, "UTF-8"), "GET", null)).cookies.map { it.name } }.getOrNull()
    }
    fun act(work: suspend () -> Unit) = scope.launch {
        busy = true
        runCatching { work() }.onFailure { note = Note(false, it.message ?: tr("Failed.")) }
        busy = false
    }
    val s = st
    val blocked = sites.firstOrNull { it.site == site.trim() }?.blocked
    Head(tr("Dreamshift Chrome"))
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(tr("A Chrome profile of its own, never your personal one. Sign in there to sites the server browser cannot sign in to (passkeys, fingerprint), then send that one site’s login to the server."), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(tr("Server"), color = p.ink, modifier = Modifier.weight(1f))
            Text(s?.let { if (!it.server.isNullOrEmpty()) it.server else tr("The server the desktop app shows") } ?: "–", style = MaterialTheme.typography.bodySmall, color = p.inkMuted) // i18n-ignore: a dash
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            OutlinedButton(onClick = {
                act {
                    st = json.decodeFromString<MacBrowserInfo>(call("/api/macbrowser/open", "POST", emptyMap()))
                    opened = true; note = null
                    if (st?.running == true) loadSites()
                }
            }, enabled = !busy && !offline && s != null) { Text(tr(if (s?.running == true) "Show the Dreamshift Chrome" else "Open the Dreamshift Chrome")) }
            Text(if (s == null) "" else tr(if (s.running) "Running" else "Not running"), style = MaterialTheme.typography.bodySmall, color = p.inkMuted, modifier = Modifier.weight(1f).padding(start = 12.dp))
        }
        if (opened) Text(tr("It opened on your computer. Sign in to the site there, then send its login from here."), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
        if (s?.running == true) {
            OutlinedTextField(site, { site = it }, label = { Text(tr("Site to send")) }, placeholder = { Text("example.com") }, singleLine = true, modifier = Modifier.fillMaxWidth()) // i18n-ignore: an example address
            if (site.isEmpty()) sites.take(8).forEach { x ->
                Row(Modifier.fillMaxWidth().clickable { site = x.site }.padding(vertical = 6.dp)) {
                    Text(x.site, color = p.ink, modifier = Modifier.weight(1f))
                    Text(cookiesText(x.cookies), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
                }
            }
            if (blocked != null) Text(blocked, style = MaterialTheme.typography.bodySmall, color = p.danger)
            val n = names
            if (n != null && blocked == null && site.isNotBlank()) {
                val head = if (n.isEmpty()) tr("No cookies for this site in the Dreamshift Chrome.") else cookiesText(n.size) + ": " + n.take(12).joinToString(", ") + (if (n.size > 12) ", …" else "") // i18n-ignore: parts go through tr()
                Text(head + " " + tr("Values are never shown or logged."), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
            }
            OutlinedButton(onClick = {
                act {
                    val r = json.decodeFromString<MacBrowserSent>(call("/api/macbrowser/send", "POST", mapOf("site" to site.trim())))
                    val out = if (r.check?.signedOut == true) plural("Sent 1 cookie for {site} to the server, but the site still shows a sign-in page there.", "Sent {n} cookies for {site} to the server, but the site still shows a sign-in page there.", r.cookies, "site" to r.site)
                    else plural("Sent 1 cookie for {site} to the server.", "Sent {n} cookies for {site} to the server.", r.cookies, "site" to r.site)
                    note = Note(true, out)
                }
            }, enabled = !busy && !offline && site.isNotBlank() && blocked == null) { Text(tr("Send login to server")) }
        }
        NoteRow(note)
    }
    Head(tr("Share with the server’s agents"))
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(tr("Off by default. While on, agents on the server can use this Dreamshift Chrome on your computer (the computer must stay awake). It ends by itself after 2 hours."), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
        val ssh = s?.ssh.orEmpty()
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(tr("SSH to the server as"), color = p.ink, modifier = Modifier.weight(1f))
            Text(ssh.ifEmpty { tr("Not set") }, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = p.inkMuted)
        }
        if (s != null && ssh.isEmpty()) Text(tr("Set the SSH address in Dreamshift on your computer first: Settings › Agent browser."), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
        val on = s?.share?.on == true
        Row(verticalAlignment = Alignment.CenterVertically) {
            OutlinedButton(onClick = {
                act {
                    runCatching { json.decodeFromString<MacBrowserInfo>(call("/api/macbrowser/share", "POST", mapOf("on" to !on))) }
                        .onSuccess { st = it; note = null }
                        .onFailure { note = Note(false, it.message ?: tr("Failed.")); load() }
                }
            }, enabled = !busy && !offline && s != null && (on || ssh.isNotEmpty())) { Text(tr(if (on) "Stop sharing" else "Share with the server")) }
            val share = s?.share
            val until = share?.until
            val text = when {
                share == null -> ""
                share.on && until != null -> tr("On until {time}", "time" to java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT, dev.taskdesk.mobile.I18n.locale).format(java.util.Date(until.toLong())))
                else -> share.error ?: tr("Off")
            }
            Text(text, style = MaterialTheme.typography.bodySmall, color = if (share?.error != null && !on) p.danger else p.inkMuted, modifier = Modifier.weight(1f).padding(start = 12.dp))
        }
    }
}

// ---- Your computer › Import from your computer ----

@Serializable private data class ImportState(val available: Boolean = false, val computer: Computer? = null, val scan: Scan? = null) {
    @Serializable data class Computer(val id: String = "", val name: String = "", val online: Boolean = false)
    @Serializable data class Scan(val at: Double = 0.0, val parts: List<Part> = emptyList())
    @Serializable data class Part(val id: String = "", val title: String = "", val detail: String = "", val importable: Boolean = false, val tick: Boolean = false, val why: String? = null)
}
@Serializable private data class ImportRun(val results: List<Result> = emptyList()) {
    @Serializable data class Result(val id: String = "", val state: String = "", val detail: String = "")
}

/** Import from your computer (server/computerimport.ts, the web's ImportComputer): what the paired computer has, a tick
 *  each, then one import. A password export file stays on the computer's app (it needs a path there). */
@Composable
internal fun ImportComputerPage(vm: VaultModel, onBack: () -> Unit) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    var st by remember { mutableStateOf<ImportState?>(null) }
    var ticks by remember { mutableStateOf<Set<String>>(emptySet()) }
    var busy by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var results by remember { mutableStateOf<List<ImportRun.Result>?>(null) }
    fun take(s: ImportState) { st = s; ticks = s.scan?.parts.orEmpty().filter { it.importable && it.tick && it.id != "passwords" }.map { it.id }.toSet() }
    LaunchedEffect(Unit) { runCatching { json.decodeFromString(ImportState.serializer(), vm.raw("/api/import-computer")) }.onSuccess(::take).onFailure { error = it.message } }
    fun scan() = scope.launch {
        busy = "scan"; error = null
        runCatching { json.decodeFromString(ImportState.Scan.serializer(), vm.raw("/api/import-computer/scan", "POST", emptyMap(), long = true)) }
            .onSuccess { s -> take((st ?: ImportState()).copy(scan = s)); results = null }.onFailure { error = it.message }
        busy = null
    }
    fun run() = scope.launch {
        busy = "run"; error = null
        runCatching { json.decodeFromString(ImportRun.serializer(), vm.raw("/api/import-computer/run", "POST", mapOf("parts" to ticks.toList()), long = true)) }
            .onSuccess { results = it.results }.onFailure { error = it.message }
        busy = null
    }
    val name = st?.computer?.name ?: tr("your computer")
    Page(tr(SettingsTree.Mac.IMPORT), onBack) {
        error?.let { e -> item { Text(e, color = p.danger, modifier = Modifier.padding(16.dp)) } }
        val s = st
        when {
            s == null -> if (error == null) item { SkeletonRows(3) }
            s.computer == null -> item { Foot(tr("No computer is connected yet")) }
            else -> {
                item {
                    Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = ::scan, enabled = busy == null && s.computer.online) { Text(if (busy == "scan") tr("Reading…") else if (s.scan == null) tr("Read my computer") else tr("Read it again")) }
                    }
                }
                if (!s.computer.online) item { Foot(tr("{name} is not connected", "name" to name)) }
                val parts = s.scan?.parts.orEmpty().filter { it.id != "passwords" }
                if (s.scan == null) item { Foot(tr("{name} has not been read yet", "name" to name)) }
                else if (parts.isEmpty()) item { Foot(tr("Nothing found on {name}", "name" to name)) }
                else {
                    item { Head(tr("Tick what to import")) }
                    item {
                        Panel {
                            parts.forEachIndexed { i, part ->
                                if (i > 0) HorizontalDivider(color = p.line)
                                val tickable = part.importable && results == null && busy == null
                                Row(Modifier.fillMaxWidth().clickable(enabled = tickable) { ticks = if (part.id in ticks) ticks - part.id else ticks + part.id }, verticalAlignment = Alignment.CenterVertically) {
                                    Checkbox(part.id in ticks, { on -> ticks = if (on) ticks + part.id else ticks - part.id }, enabled = tickable)
                                    Column(Modifier.weight(1f)) {
                                        Text(part.title, color = if (part.importable) p.ink else p.inkFaint)
                                        Text(part.why ?: part.detail, style = MaterialTheme.typography.bodySmall, color = p.inkFaint, maxLines = 3, overflow = TextOverflow.Ellipsis)
                                    }
                                    results?.firstOrNull { it.id == part.id }?.let { r ->
                                        Text(tr(when (r.state) { "done" -> "Done"; "failed" -> "Failed"; else -> "Skipped" }), style = MaterialTheme.typography.labelSmall, color = if (r.state == "failed") p.danger else p.inkMuted) // i18n-ignore: translated here
                                    }
                                }
                            }
                        }
                    }
                    val r = results
                    if (r == null) item {
                        Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
                            androidx.compose.material3.Button(onClick = ::run, enabled = busy == null && ticks.isNotEmpty() && s.computer.online) { Text(if (busy == "run") tr("Importing…") else tr("Import")) }
                        }
                    } else {
                        // The results end the list (Done), never the same ticks again: people imported again and again.
                        // Back to the list only when a part failed, with only the failed parts ticked (web/importcomputer.ts retryTicks).
                        item { Foot(tr("{done} imported · {skipped} skipped · {failed} failed", "done" to r.count { it.state == "done" }, "skipped" to r.count { it.state == "skipped" }, "failed" to r.count { it.state == "failed" })) }
                        item {
                            Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                if (r.any { it.state == "failed" }) OutlinedButton(onClick = { ticks = r.filter { it.state == "failed" }.map { it.id }.toSet(); results = null }) { Text(tr("Back to the list")) }
                                androidx.compose.material3.Button(onClick = onBack) { Text(tr("Done")) }
                            }
                        }
                    }
                }
            }
        }
    }
}

// ---- Passwords and keys: Your vaults (New vault, Import), Your devices, Copy a connected vault in ----

/** GET /api/passwords (the web's PwPage): no secret, only names, levels and the devices. */
@Serializable internal data class PwWeb(
    val available: Boolean = false,
    val vaults: List<Vault> = emptyList(),
    val phone: Boolean = false,
    val computers: List<Computer> = emptyList(),
    val toSetUp: List<ToSetUp> = emptyList(),
    val connected: List<Connected> = emptyList(),
) {
    @Serializable data class Vault(val slug: String = "", val name: String = "", val level: String = "", val from: From? = null)
    @Serializable data class From(val vault: String = "", val sync: Boolean = false, val at: Double? = null, val error: String? = null)
    /** A connected computer not set up for the vaults yet (`mac`: its channel id). */
    @Serializable data class ToSetUp(val mac: String = "", val name: String = "", val platform: String? = null)
    /** `mac`: its channel id (which computer Give phone {n} vaults goes to); `toShare`: vaults only it holds;
     *  `switchKey`: it still needs the one-time switch to the bound key (web/bindswitch.ts), done on that computer. */
    @Serializable data class Computer(val publicKey: String = "", val host: String = "", val label: String? = null, val mac: String? = null, val online: Boolean = false, val linked: Boolean = false, val toShare: Int = 0, val switchKey: Boolean = false, val platform: String? = null) {
        /** The name shown (ComputerName.kt). */
        val shown: String get() = dev.taskdesk.mobile.ComputerName.label(label, host)
    }
    @Serializable data class Connected(val slug: String = "", val name: String = "", val manager: String = "", val tier: String = "")
}

internal suspend fun loadPwWeb(vm: VaultModel): PwWeb? = runCatching { json.decodeFromString(PwWeb.serializer(), vm.raw("/api/passwords")) }.getOrNull()

/** The vault levels as the web names them (web/PasswordVaults.tsx LEVEL), English keys. */
private val LEVELS = listOf("free" to "Fills at once", "approval" to "Asks you", "never" to "Never for agents") // i18n-ignore: translated where shown

/** Your vaults' two rows: New vault (a name and a level, POST /api/passwords/vault) and Import, like the web's: pick the
 *  password manager (PwAppChooser), its export steps (PwAppSteps), the file from the phone's files, a preview, the vault,
 *  then POST /api/passwords/import. `reload`: the lists again after a change. */
@Composable
internal fun VaultActions(vm: VaultModel, web: PwWeb?, reload: () -> Unit) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var creating by remember { mutableStateOf(false) }
    var file by remember { mutableStateOf<Pair<String, String>?>(null) }
    var preview by remember { mutableStateOf<JsonObject?>(null) }
    var busy by remember { mutableStateOf(false) }
    // Right after an import into a vault that fills at once: Move to a protected vault… (its suggested items).
    var split by remember { mutableStateOf<Triple<String, String, List<dev.taskdesk.mobile.vault.PwSplit>>?>(null) }
    var choosing by remember { mutableStateOf(false) }
    var app by remember { mutableStateOf<PwApp?>(null) }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        val name = runCatching { ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c -> if (c.moveToFirst()) c.getString(0) else null } }.getOrNull() ?: "export.csv" // i18n-ignore: a file name
        val data = runCatching { ctx.contentResolver.openInputStream(uri)?.use { it.readBytes() } }.getOrNull()
        if (data == null) { vm.note.value = Note(false, tr("The file could not be read.")); return@rememberLauncherForActivityResult }
        val b64 = Base64.encodeToString(data, Base64.NO_WRAP)
        file = name to b64
        scope.launch {
            busy = true
            runCatching { json.parseToJsonElement(vm.raw("/api/passwords/preview", "POST", mapOf("fileName" to name, "data" to b64))).jsonObject }
                .onSuccess { preview = it }.onFailure { file = null; vm.note.value = Note(false, it.message ?: tr("Failed.")) }
            busy = false
        }
    }
    Row(Modifier.padding(horizontal = 16.dp, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        TextButton(onClick = { creating = true }, enabled = web?.available == true) { Text(tr(SettingsTree.Passwords.NEW_VAULT)) }
        TextButton(onClick = { choosing = true }, enabled = web?.available == true && web.vaults.isNotEmpty() && !busy) { Text(if (busy) tr("Reading…") else tr(SettingsTree.Passwords.IMPORT)) }
    }
    if (choosing) PwAppChooser(onPick = { choosing = false; app = it }, onDismiss = { choosing = false })
    app?.takeIf { preview == null }?.let { a -> PwAppSteps(a, busy, onPickFile = { pick.launch(arrayOf("*/*")) }, onChange = { app = null; choosing = true }, onDismiss = { app = null }) }
    if (creating) {
        var name by remember { mutableStateOf("") }
        var level by remember { mutableStateOf("approval") }
        AlertDialog(
            onDismissRequest = { creating = false },
            title = { Text(tr("New vault")) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(name, { name = it }, singleLine = true, label = { Text(tr("New vault name")) }, modifier = Modifier.fillMaxWidth())
                    Text(tr("Level"), style = MaterialTheme.typography.labelMedium, color = p.inkFaint)
                    LEVELS.forEach { (id, label) ->
                        Row(Modifier.fillMaxWidth().clickable { level = id }, verticalAlignment = Alignment.CenterVertically) {
                            RadioButton(level == id, { level = id })
                            Icon(LineIcons.level(id), null, Modifier.padding(end = 6.dp).size(16.dp), tint = p.inkMuted)
                            Text(tr(label))
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(enabled = name.isNotBlank(), onClick = {
                    creating = false
                    scope.launch {
                        runCatching { vm.raw("/api/passwords/vault", "POST", mapOf("name" to name.trim(), "level" to level)) }
                            .onFailure { vm.note.value = Note(false, it.message ?: tr("Failed.")) }
                        reload()
                    }
                }) { Text(tr("Make vault")) }
            },
            dismissButton = { TextButton(onClick = { creating = false }) { Text(tr("Cancel")) } },
        )
    }
    val pv = preview
    val f = file
    if (pv != null && f != null) {
        var into by remember { mutableStateOf(web?.vaults?.firstOrNull()?.slug ?: "") }
        val close = { preview = null; file = null; app = null }
        AlertDialog(
            onDismissRequest = close,
            title = { Text(tr("Import")) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(tr("Export file"), style = MaterialTheme.typography.labelMedium, color = p.inkFaint)
                    val n = { k: String -> pv[k]?.jsonPrimitive?.intOrNull ?: 0 }
                    // A file of another app's export: read as what it is, and said so (as on the web).
                    val format = pv["format"]?.jsonPrimitive?.contentOrNull
                    val a = app
                    if (a != null && format != null && a.id != "other" && format !in a.formats) {
                        Text(tr("This file is a {format} export, not {app}. Dreamshift reads it as what it is.", "format" to (pv["label"]?.jsonPrimitive?.contentOrNull ?: format).replace(Regex(" \\(.*\\)$"), ""), "app" to tr(a.name)), style = MaterialTheme.typography.bodySmall, color = p.warn)
                    }
                    Text("${pv["label"]?.jsonPrimitive?.contentOrNull ?: f.first} · ${loginCount(n("logins"))}" + (if (n("cards") > 0) " · " + cardCount(n("cards")) else "") + (if (n("notes") > 0) " · " + noteCount(n("notes")) else "")) // i18n-ignore: its parts go through tr()
                    // What the import leaves out (as on the web and the iPhone).
                    pv["warnings"]?.jsonArray.orEmpty().mapNotNull { it.jsonPrimitive.contentOrNull }.forEach { w ->
                        Text(w, style = MaterialTheme.typography.bodySmall, color = p.warn)
                    }
                    Text(tr("Into vault"), style = MaterialTheme.typography.labelMedium, color = p.inkFaint)
                    web?.vaults.orEmpty().forEach { v ->
                        Row(Modifier.fillMaxWidth().clickable { into = v.slug }, verticalAlignment = Alignment.CenterVertically) {
                            RadioButton(into == v.slug, { into = v.slug })
                            Text(v.name)
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(enabled = into.isNotEmpty(), onClick = {
                    close()
                    scope.launch {
                        runCatching { json.parseToJsonElement(vm.raw("/api/passwords/import", "POST", mapOf("slug" to into, "fileName" to f.first, "data" to f.second), long = true)).jsonObject }
                            .onSuccess { r ->
                                val k = { x: String -> r[x]?.jsonPrimitive?.intOrNull ?: 0 }
                                vm.note.value = Note(true, if (k("skipped") > 0) tr("Imported: {added} new, {updated} updated, {skipped} skipped (nothing to keep). Delete the export file now: it holds every password in the clear.", "added" to k("added"), "updated" to k("updated"), "skipped" to k("skipped"))
                                    else tr("Imported: {added} new, {updated} updated. Delete the export file now: it holds every password in the clear.", "added" to k("added"), "updated" to k("updated")))
                                val dest = web?.vaults?.firstOrNull { it.slug == into }
                                val sg = runCatching { json.decodeFromJsonElement(dev.taskdesk.mobile.vault.PwSplits.serializer(), r).suggestions }.getOrDefault(emptyList())
                                if (dest?.level == "free" && sg.isNotEmpty()) split = Triple(dest.slug, dest.name, sg)
                            }
                            .onFailure { vm.note.value = Note(false, it.message ?: tr("Failed.")) }
                        reload()
                    }
                }) { Text(tr("Import {n}", "n" to listOf("logins", "cards", "notes").sumOf { pv[it]?.jsonPrimitive?.intOrNull ?: 0 })) }
            },
            dismissButton = { TextButton(onClick = close) { Text(tr("Cancel")) } },
        )
    }
    split?.let { (slug, name, sg) -> SplitDialog(vm, slug, name, sg) { moved -> split = null; if (moved) reload() } }
}

/** Your devices: this phone and each computer that keeps its own key of the vaults that ask you, each with the web's
 *  Give phone {n} vaults and Remove (ComputerActions; setting a computer up happens on it), then Website logins on your
 *  computer (`website`, where a computer is linked). `web` null: the server has no vaults of its own; only Website logins
 *  shows. */
internal fun LazyListScope.devicesBlock(web: PwWeb?, vm: VaultModel, reload: () -> Unit, website: (@Composable () -> Unit)?) {
    if (web == null && website == null) return
    val P = SettingsTree.Passwords
    item { Head(tr(P.DEVICES)) }
    if (web != null) {
        item {
            val p = LocalPalette.current
            // Devices as a table (web PasswordVaults.tsx DeviceRow): the platform's icon and the name, then the columns
            // linked · online · its key (the words on a long press), Remove at the end; text under the name only when
            // something is missing.
            Panel {
                CellRow(tr(P.PHONE), sub = if (web.phone) null else tr("Not set up yet"), lead = { Icon(LineIcons.Phone, tr("Phone"), Modifier.size(18.dp), tint = p.inkMuted) }) {
                    IconCell(null, null); IconCell(null, null)
                    if (web.phone) IconCell(tr("Set up: opens your vaults with Face ID and approves"), LineIcons.Fingerprint) else IconCell(null, null)
                    Spacer(Modifier.width(40.dp))
                }
                // Not set up yet: this phone is where it happens, so the row sets it up itself (the same as Website logins › Set up).
                if (!web.phone) {
                    val busy by vm.busy.collectAsState()
                    Row(Modifier.padding(start = 32.dp)) {
                        TextButton(enabled = busy == null, onClick = { vm.setUpLogins(false) }) {
                            if (busy == "key") ShimmerText(tr("Setting up…")) else Text(tr("Set up"))
                        }
                    }
                }
                if (web.computers.isEmpty() && web.toSetUp.isEmpty()) { HorizontalDivider(color = p.line); Text(tr("No computer yet"), style = MaterialTheme.typography.bodySmall, color = p.inkFaint) }
                web.computers.forEach { c -> HorizontalDivider(color = p.line); ComputerActions(vm, c, reload) }
                web.toSetUp.forEach { t -> HorizontalDivider(color = p.line); SetUpComputer(vm, t, reload) }
            }
        }
        item { Foot(tr("Each device keeps its own key for the vaults that ask you, and works on its own. Set up as many computers as you like; link your phone with each and they show the same vaults. A request goes to all of them, and any one decides.")) }
    }
    if (website != null) item { website() }
}

/** Copy a connected vault in: a connected vault that fills at once into one of the person's vaults, kept in sync or once
 *  (POST /api/passwords/copy), and Stop syncing for the ones that sync (POST /api/passwords/stop-sync). */
internal fun LazyListScope.copyBlock(vm: VaultModel, web: PwWeb, reload: () -> Unit) {
    val free = web.connected.filter { it.tier == "free" }
    if (free.isEmpty() || web.vaults.isEmpty()) return
    item { Head(tr(SettingsTree.Passwords.COPY_IN)) }
    item {
        val p = LocalPalette.current
        val scope = rememberCoroutineScope()
        var from by remember { mutableStateOf(free.first().slug) }
        var to by remember { mutableStateOf(web.vaults.first().slug) }
        var sync by remember { mutableStateOf(true) }
        var busy by remember { mutableStateOf(false) }
        Panel {
            PickRow(tr("From"), free.map { it.slug to "${it.name} (${it.manager})" }, from) { from = it }
            PickRow(tr("Into"), web.vaults.map { it.slug to it.name }, to) { to = it }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(tr("Keep in sync"), color = p.ink, modifier = Modifier.weight(1f))
                Switch(sync, { sync = it }, colors = tdSwitchColors())
            }
            TextButton(enabled = !busy, onClick = {
                busy = true
                scope.launch {
                    runCatching { json.parseToJsonElement(vm.raw("/api/passwords/copy", "POST", mapOf("from" to from, "to" to to, "sync" to sync), long = true)).jsonObject }
                        .onSuccess { r ->
                            val k = { x: String -> r[x]?.jsonPrimitive?.intOrNull ?: 0 }
                            vm.note.value = Note(true, if (k("failed") > 0) tr("Copied: {added} new, {updated} updated, {failed} could not be read.", "added" to k("added"), "updated" to k("updated"), "failed" to k("failed"))
                                else tr("Copied: {added} new, {updated} updated.", "added" to k("added"), "updated" to k("updated")))
                        }
                        .onFailure { vm.note.value = Note(false, it.message ?: tr("Failed.")) }
                    busy = false
                    reload()
                }
            }) { Text(if (busy) tr("Copying…") else tr("Copy")) }
            web.vaults.filter { it.from?.sync == true }.forEach { v ->
                HorizontalDivider(color = p.line)
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("${v.name} ← ${web.connected.firstOrNull { it.slug == v.from!!.vault }?.name ?: v.from!!.vault}", color = p.ink) // i18n-ignore: names
                        (v.from!!.error ?: v.from.at?.let { tr("last copied {when}", "when" to ago(it.toLong())) })?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = p.inkFaint) }
                    }
                    TextButton(onClick = { scope.launch { runCatching { vm.raw("/api/passwords/stop-sync", "POST", mapOf("slug" to v.slug)) }; reload() } }) { Text(tr("Stop syncing")) }
                }
            }
        }
    }
    item { Foot(tr("Reads every login of a connected vault that fills at once and stores it in one of your vaults. Kept in sync: copied again every 6 hours. Vaults that ask you each time cannot be read by the server: export them from the app and import the file.")) }
}

@Composable
private fun PickRow(label: String, options: List<Pair<String, String>>, value: String, onPick: (String) -> Unit) {
    val p = LocalPalette.current
    var open by remember { mutableStateOf(false) }
    Box {
        Row(Modifier.fillMaxWidth().clickable { open = true }.padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(label, color = p.ink, modifier = Modifier.weight(1f))
            Text(options.firstOrNull { it.first == value }?.second ?: "", style = MaterialTheme.typography.bodySmall, color = p.inkMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        DropdownMenu(open, { open = false }, modifier = Modifier.align(Alignment.TopEnd)) {
            options.forEach { (id, name) -> DropdownMenuItem(text = { Text(name, fontWeight = if (id == value) FontWeight.SemiBold else null) }, onClick = { open = false; onPick(id) }) }
        }
    }
}

// ---- Environments › Advanced › Shared links ----

@Serializable private data class SharesPage(val shares: List<Share> = emptyList()) {
    @Serializable data class Share(val id: String = "", val label: String = "", val port: Int = 0, val link: String = "", val people: List<String> = emptyList())
}

/** Shared links (server/mesh.ts shares): local ports shared only on this server's network, with Copy link and Stop
 *  (GET /api/mesh/shares, DELETE /api/mesh/shares/<id>). */
internal fun LazyListScope.sharedLinksBlock(api: Api) {
    item { Head(tr(SettingsTree.Places.SHARED_LINKS)) }
    item {
        val p = LocalPalette.current
        val scope = rememberCoroutineScope()
        val clipboard = LocalClipboardManager.current
        val uri = androidx.compose.ui.platform.LocalUriHandler.current
        var shares by remember { mutableStateOf<List<SharesPage.Share>?>(null) }
        suspend fun load() { shares = runCatching { json.decodeFromString(SharesPage.serializer(), api.call("/api/mesh/shares")).shares }.getOrNull() ?: shares ?: emptyList() }
        var error by remember { mutableStateOf<String?>(null) }
        LaunchedEffect(Unit) { load() }
        val list = shares
        Panel {
            error?.let { Text(it, color = p.danger, style = MaterialTheme.typography.bodySmall) }
            when {
                list == null -> SkeletonRows(2)
                list.isEmpty() -> Text(tr("No shared links open."), color = p.inkFaint)
                else -> list.forEachIndexed { i, s ->
                    if (i > 0) HorizontalDivider(color = p.line)
                    Column {
                        Text(s.label, color = p.ink)
                        Text(if (s.people.isNotEmpty()) tr("Port {port} · {people}", "port" to s.port, "people" to s.people.joinToString(", ")) else tr("Port {port} · Only you", "port" to s.port), style = MaterialTheme.typography.bodySmall, color = p.inkFaint)
                        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            // Open, Copy link and Stop, as on the web (web/Network.tsx) and the iPhone.
                            TextButton(onClick = { runCatching { uri.openUri(s.link) } }) { Text(tr("Open")) }
                            TextButton(onClick = { clipboard.setText(AnnotatedString(s.link)) }) { Text(tr("Copy link")) }
                            TextButton(onClick = { scope.launch { error = null; runCatching { api.call("/api/mesh/shares/${java.net.URLEncoder.encode(s.id, "UTF-8")}", "DELETE") }.onFailure { error = it.message ?: tr("Failed.") }; load() } }) { Text(tr("Stop"), color = p.danger) }
                        }
                    }
                }
            }
        }
    }
    item { Foot(tr("Local ports shared only on this server's network. They do not work outside the network.")) }
}

/** A computer's actions in Your devices, as on the web: Give phone {n} vaults (the computer seals the vaults only it holds
 *  to this phone's key; it asks there first, so the answer can take minutes: POST /api/site-logins/computer/share) and
 *  Remove (its copies of the vaults go, the other devices keep theirs: asked here, then the phone's own approval;
 *  POST /api/site-logins/mac/remove). */
@Composable
private fun ComputerActions(vm: VaultModel, c: PwWeb.Computer, reload: () -> Unit) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf<String?>(null) }
    var removing by remember { mutableStateOf(false) }
    val kind = when (c.platform) { "windows" -> tr("Windows PC"); "linux" -> tr("Linux computer"); else -> tr("Mac") }
    CellRow(c.shown, lead = { Tip(kind) { Icon(LineIcons.platform(c.platform), kind, Modifier.size(18.dp), tint = p.inkMuted) } }) {
        if (c.linked) IconCell(tr("Linked with your phone"), LineIcons.Link)
        else IconCell(tr("On its own: link it on the phone (Settings › Your computer)"), LineIcons.Unlink, CellTone.WARN)
        Tip(if (c.online) tr("Online") else tr("Offline now")) {
            Box(Modifier.size(Cell.SIZE).semantics { contentDescription = if (c.online) tr("Online") else tr("Offline now") }, contentAlignment = Alignment.Center) { Dot(if (c.online) DotTone.ok else DotTone.muted) }
        }
        if (c.switchKey) IconCell(tr("{host} needs a one-time security switch; open Dreamshift on it", "host" to c.shown), LineIcons.Fingerprint, CellTone.WARN)
        else IconCell(when (c.platform) {
            "windows" -> tr("Keeps the key with Windows' data protection; approves with Windows Hello, or a confirmation where Hello is not set up")
            "linux" -> tr("Keeps the key in your keyring (or a file only you can read); approves with a confirmation, as Linux has no Touch ID")
            else -> tr("Keeps the key in its Secure Enclave; approves with Touch ID")
        }, if (c.platform == "windows" || c.platform == "linux") LineIcons.Shield else LineIcons.Fingerprint)
        Tip(tr("Remove this computer: its copies of your vaults go, your other devices keep theirs")) {
            IconButton(onClick = { removing = true }, enabled = busy == null, modifier = Modifier.size(40.dp)) {
                Icon(LineIcons.Trash, tr("Remove {host}", "host" to c.shown), Modifier.size(Cell.ICON), tint = p.inkMuted)
            }
        }
    }
    if (c.linked && c.toShare > 0) Row(Modifier.padding(start = 32.dp), horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
        run {
            TextButton(enabled = busy == null && c.online, onClick = {
                busy = "share"
                scope.launch {
                    runCatching { json.parseToJsonElement(vm.raw("/api/site-logins/computer/share", "POST", c.mac?.let { mapOf("mac" to it) } ?: emptyMap(), long = true)).jsonObject }
                        .onSuccess { r ->
                            val error = r["error"]?.jsonPrimitive?.contentOrNull
                            val shared = r["shared"]?.jsonPrimitive?.intOrNull ?: 0
                            vm.note.value = when {
                                error != null -> Note(false, error)
                                shared > 0 -> Note(true, tr("Your phone has the vaults of {host} now.", "host" to c.shown))
                                else -> Note(false, tr("{host} did not give any vault. Approve it there, then try again.", "host" to c.shown))
                            }
                        }
                        .onFailure { vm.note.value = Note(false, it.message ?: tr("Failed.")) }
                    busy = null
                    reload()
                }
            }) {
                if (busy == "share") {
                    Text(tr("Waiting for {host}…", "host" to c.shown), Modifier.busy(true))
                } else Text(plural("Give phone 1 vault", "Give phone {n} vaults", c.toShare))
            }
        }
    }
    if (c.linked && c.toShare > 0 && !c.online) Text(tr("{host} is offline: open Dreamshift there to give your phone its vaults.", "host" to c.shown), style = MaterialTheme.typography.bodySmall, color = p.warn)
    // The one-time switch to the bound key runs on that computer (Touch ID there); the phone only says so.
    if (removing) AlertDialog(
        onDismissRequest = { removing = false },
        title = { Text(tr("Remove {host}?", "host" to c.shown)) },
        text = { Text(tr("Remove this computer: its copies of your vaults go, your other devices keep theirs")) },
        confirmButton = {
            TextButton(onClick = {
                removing = false
                scope.launch {
                    // A destructive change of the vaults' keys: the phone's owner confirms it (fingerprint, face or screen lock).
                    val ok = runCatching { dev.taskdesk.mobile.secure.Auth.confirm(tr("Remove {host} from your vaults", "host" to c.shown), c.shown) }
                    if (ok.isFailure) { ok.exceptionOrNull()?.takeIf { it !is dev.taskdesk.mobile.secure.Cancelled }?.let { vm.note.value = Note(false, it.message ?: tr("Failed.")) }; return@launch }
                    busy = "remove"
                    runCatching { vm.raw("/api/site-logins/mac/remove", "POST", mapOf("publicKey" to c.publicKey)) }
                        .onSuccess { vm.note.value = Note(true, tr("{host} removed: its copies are gone, your other devices keep approving.", "host" to c.shown)) }
                        .onFailure { vm.note.value = Note(false, it.message ?: tr("Failed.")) }
                    busy = null
                    reload()
                }
            }) { Text(tr("Remove"), color = p.danger) }
        },
        dismissButton = { TextButton(onClick = { removing = false }) { Text(tr("Cancel")) } },
    )
}

/** A connected computer not set up for the vaults yet: Set up starts it there (the computer makes its own key; POST
 *  /api/site-logins/computer, the web's "Set up" in Your devices), with its progress and the result. */
@Composable
private fun SetUpComputer(vm: VaultModel, t: PwWeb.ToSetUp, reload: () -> Unit) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    val kind = when (t.platform) { "windows" -> tr("Windows PC"); "linux" -> tr("Linux computer"); else -> tr("Mac") }
    CellRow(t.name, lead = { Tip(kind) { Icon(LineIcons.platform(t.platform), kind, Modifier.size(18.dp), tint = p.inkMuted) } }) {
        IconCell(when (t.platform) {
            "windows" -> tr("Keeps the key with Windows' data protection; approves with Windows Hello, or a confirmation where Hello is not set up")
            "linux" -> tr("Keeps the key in your keyring (or a file only you can read); approves with a confirmation, as Linux has no Touch ID")
            else -> tr("Keeps the key in its Secure Enclave; approves with Touch ID")
        }, if (t.platform == "mac" || t.platform == null) LineIcons.Fingerprint else LineIcons.Shield)
        TextButton(enabled = !busy, onClick = {
            busy = true
            scope.launch {
                runCatching { json.parseToJsonElement(vm.raw("/api/site-logins/computer", "POST", mapOf("replace" to false, "mac" to t.mac), long = true)).jsonObject }
                    .onSuccess { r -> vm.note.value = Note(true, tr("{host} is set up for your vaults.", "host" to (r["host"]?.jsonPrimitive?.contentOrNull?.ifEmpty { null } ?: t.name))) }
                    .onFailure { vm.note.value = Note(false, it.message ?: tr("Failed.")) }
                busy = false
                reload()
            }
        }) {
            if (busy) Text(tr("Setting up…"), Modifier.busy(true))
            else Text(tr("Set up"))
        }
    }
}

/** "1 cookie" or "{n} cookies" (Send login to server: a site in the list, its cookie names). */
internal fun cookiesText(n: Int): String = plural("1 cookie", "{n} cookies", n)
