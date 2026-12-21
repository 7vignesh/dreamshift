package dev.taskdesk.mobile.ui

import android.graphics.Bitmap
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.unit.dp
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import dev.taskdesk.mobile.api.Api
import dev.taskdesk.mobile.api.MeshDevice
import dev.taskdesk.mobile.api.Me
import dev.taskdesk.mobile.api.MeshPage
import dev.taskdesk.mobile.api.Place
import dev.taskdesk.mobile.EnvMap
import dev.taskdesk.mobile.Pairing
import dev.taskdesk.mobile.tr
import kotlinx.coroutines.launch

/** Settings › Environments, with the same devices in the map and the list, plus Load. */
@Composable
fun DevicesScreen(
    api: Api, pairing: Pairing, me: Me? = null, windowsOnly: Boolean = false,
    offline: Boolean = false, onDisconnect: () -> Unit = {}, servers: ServerChoice? = null, onRemove: (String) -> Unit = {},
    onBack: () -> Unit,
) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    var mesh by remember { mutableStateOf<MeshPage?>(null) }
    var meshLoaded by remember { mutableStateOf(false) }
    var places by remember { mutableStateOf<List<Place>?>(null) }
    var placesLoaded by remember { mutableStateOf(false) }
    var removing by remember { mutableStateOf<MeshDevice?>(null) }
    var renaming by remember { mutableStateOf<MeshDevice?>(null) }
    var renameText by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var addingPlace by remember { mutableStateOf(false) }
    // A failed add shows in the dialog: the page's error line is behind it.
    var placeError by remember { mutableStateOf<String?>(null) }
    var placeName by remember { mutableStateOf("") }
    var placeSsh by remember { mutableStateOf("") }
    var removingPlace by remember { mutableStateOf<Place?>(null) }
    var selected by remember { mutableStateOf<String?>(null) }
    var fullMap by remember { mutableStateOf(false) }
    var addMenu by remember { mutableStateOf(false) }
    val admin = me?.multiplayer != true || me.admin == true

    suspend fun loadMesh() {
        runCatching { api.mesh() }.onSuccess { mesh = it; error = null }.onFailure { error = it.message }
        meshLoaded = true
    }
    // The network blocks at the end; a device that joined with their code shows up in My devices too.
    val net = rememberNetworkBlocks(api, pairing)
    LaunchedEffect(net.mesh) { net.mesh?.let { mesh = it } }
    LaunchedEffect(Unit) {
        launch { loadMesh() }
        launch {
            runCatching { api.places() }.onSuccess { places = it }.onFailure { if (places == null) error = it.message }
            placesLoaded = true
        }
    }
    suspend fun loadPlaces(fresh: Boolean = false) { runCatching { api.places(fresh) }.onSuccess { places = it } }
    fun placeAction(block: suspend () -> Unit) = scope.launch {
        runCatching { block() }.onSuccess { error = null }.onFailure { error = it.message }
        loadPlaces()
    }
    // An error shows at the top of the page: scroll up to it, or the tap looks like it did nothing.
    val list = rememberLazyListState()
    LaunchedEffect(error) { if (error != null) list.animateScrollToItem(0) }

    val P = dev.taskdesk.mobile.SettingsTree.Places
    // Load (LoadScreen.kt): is this server big enough for its agents; opened from its row below, back returns here.
    var showLoad by remember { mutableStateOf(false) }
    val isServer = pairing.isDemo || (net.isServerNow ?: (me?.multiplayer == true))
    if (showLoad) {
        LoadScreen(api, isServer, onBack = { showLoad = false })
        return
    }
    val mapServers = servers?.entries.orEmpty().map { EnvMap.MapServer(it.id, it.label, it.host, it.id == servers?.current) }
    val devices = EnvMap.envDevices(EnvMap.EnvInput(places.orEmpty(), mesh?.devices.orEmpty(), mapServers,
        if (isServer) "server" else "computer", servers?.currentLabel ?: tr("This server"), EnvMap.Client("phone", tr("This phone"))))
    val picked = devices.firstOrNull { it.id == selected }
    val canForget: (String) -> Boolean = { true }
    fun select(id: String) { selected = if (selected == id) null else id }
    fun actionsForUi(device: EnvMap.EnvDevice): List<String> {
        val list = EnvMap.actionsFor(device, admin, canForget).toMutableList()
        if (device.device != null) {
            val rmIdx = list.indexOf("remove")
            if (rmIdx >= 0) list.add(rmIdx, "rename") else list.add("rename")
        }
        return list
    }
    fun act(device: EnvMap.EnvDevice, action: String) {
        when (action) {
            "use" -> device.place?.let { id -> placeAction { api.defaultPlace(id) } }
            "switch" -> device.server?.let { id -> fullMap = false; servers?.onSwitch?.invoke(id) }
            "rename" -> {
                fullMap = false
                mesh?.devices?.firstOrNull { it.id == device.device }?.let { d ->
                    renameText = device.name
                    renaming = d
                }
            }
            "remove" -> {
                fullMap = false
                when (EnvMap.removeTarget(device, admin, canForget)) {
                    "device" -> removing = mesh?.devices?.firstOrNull { it.id == device.device }
                    "place" -> removingPlace = places?.firstOrNull { it.id == device.place }
                    "server" -> net.removing = servers?.entries?.firstOrNull { it.id == device.server }
                }
            }
        }
    }

    // Add sits in the top bar like every other page's add (Team, Memory): never a filled button inside the list.
    Page(tr(dev.taskdesk.mobile.SettingsTree.section("places").key), onBack, list, actions = {
        Box {
            IconButton(onClick = { addMenu = true }) { Icon(Icons.Filled.Add, tr("Add")) }
            DropdownMenu(expanded = addMenu, onDismissRequest = { addMenu = false }) {
                if (mesh?.on == true) {
                    DropdownMenuItem(text = { Text(tr("Add phone")) }, onClick = { addMenu = false; net.add("phone") })
                    DropdownMenuItem(text = { Text(tr("Add computer")) }, onClick = { addMenu = false; net.scanComputer() })
                }
                if (servers != null) DropdownMenuItem(text = { Text(tr("Add server")) },
                    onClick = { addMenu = false; servers.onAdd() })
                if (admin) DropdownMenuItem(text = { Text(tr("Add SSH environment")) }, onClick = {
                    addMenu = false; placeName = ""; placeSsh = ""; placeError = null; addingPlace = true
                })
            }
        }
    }) {
        error?.let { e -> item { Text(e, color = p.danger, modifier = Modifier.padding(16.dp)) } }
        networkInvite(net)
        if ((places == null && !placesLoaded) || (mesh == null && !meshLoaded)) {
            if (error == null) item { SkeletonRows(4, leading = SkeletonLeading.DOT, trailing = SkeletonTrailing.BADGE) }
        } else {
            item { EnvMapView(devices, selected, ::select, Modifier.padding(horizontal = 16.dp), onExpand = { fullMap = true }) }
            picked?.let { device ->
                item { EnvDeviceRows(device, actionsForUi(device), { act(device, it) }, detail = true) }
            }
            EnvMap.GROUPS.forEach { kind ->
                val group = devices.filter { it.kind == kind }
                if (group.isNotEmpty()) {
                    item { Head(tr(groupName(kind))) }
                    group.forEach { device ->
                        item(key = device.id) {
                            EnvDeviceRows(device, actionsForUi(device), { act(device, it) },
                                onSelect = { select(device.id) })
                        }
                    }
                }
            }
        }

        // Where new tasks run: the person's placement settings (server/placement.ts), with a computer linked.
        if (places?.any { it.mac == true } == true && !windowsOnly) {
            item { Head(tr(P.WHERE_NEW_TASKS)) }
            item { PlacementRows({ path, method, body -> api.call(path, method, body) }, windowsOnly) }
        }

        // Load: is this server big enough for its agents (the web's row under Where new tasks run, web/Load.tsx).
        if (!pairing.isDemo) {
            item { Spacer8() }
            item { SettingsRow(tr("Load"), value = if (isServer) tr("Is this server big enough for its agents?") else tr("Is this computer big enough for its agents?")) { showLoad = true } }
        }

        networkAdvanced(net, api, pairing, onDisconnect)
    }
    if (fullMap) Dialog(onDismissRequest = { fullMap = false }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(Modifier.fillMaxSize().padding(12.dp)) {
            TextButton(onClick = { fullMap = false }) { Text(tr("Close")) }
            EnvMapView(devices, selected, ::select, Modifier.weight(1f), full = true)
            picked?.let { device ->
                EnvDeviceRows(device, actionsForUi(device), { act(device, it) }, detail = true)
            }
        }
    }
    NetworkDialogs(net, me, onDisconnect, servers, onRemove)

    removingPlace?.let { pl ->
        AlertDialog(
            onDismissRequest = { removingPlace = null },
            title = { Text(tr("Remove {name}?", "name" to pl.name)) },
            text = { Text(tr("New chats no longer run there. Add it again any time.")) },
            confirmButton = { TextButton(onClick = { removingPlace = null; placeAction { api.removePlace(pl.id) } }) { Text(tr("Remove"), color = p.danger) } },
            dismissButton = { TextButton(onClick = { removingPlace = null }) { Text(tr("Cancel")) } },
        )
    }
    if (addingPlace) AlertDialog(
        onDismissRequest = { if (!busy) addingPlace = false },
        title = { Text(tr("Add a place")) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(placeName, { placeName = it }, label = { Text(tr("Name")) }, placeholder = { Text(tr("Build server")) }, singleLine = true)
                OutlinedTextField(placeSsh, { placeSsh = it }, label = { Text(tr("SSH host")) }, placeholder = { Text(tr("my-server or user@host")) }, singleLine = true)
                Text(tr("A machine the server reaches with SSH (key login, an alias from its ~/.ssh/config or user@host), with an AI CLI installed and signed in. Dreamshift checks it right away."), style = MaterialTheme.typography.bodySmall, color = p.inkFaint)
                placeError?.let { Text(it, color = p.danger, style = MaterialTheme.typography.bodyMedium) }
            }
        },
        confirmButton = {
            TextButton(enabled = !busy && placeName.isNotBlank() && placeSsh.isNotBlank(), onClick = {
                scope.launch {
                    busy = true
                    placeError = null
                    runCatching { api.addPlace(placeName.trim(), placeSsh.trim()) }
                        .onSuccess { pl -> addingPlace = false; error = if (pl.status?.ok == false) "${pl.name}: ${pl.status.error ?: tr("not reachable")}" else null }
                        .onFailure { placeError = it.message }
                    busy = false
                    loadPlaces()
                }
            }) { Text(if (busy) tr("Checking…") else tr("Add and check"), Modifier.busy(busy)) }
        },
        dismissButton = { TextButton(onClick = { addingPlace = false }, enabled = !busy) { Text(tr("Cancel")) } },
    )
    removing?.let { d ->
        AlertDialog(
            onDismissRequest = { removing = null },
            title = { Text(tr("Remove {name}?", "name" to d.name)) },
            text = { Text(tr("It can no longer reach this server until you add it again.")) },
            confirmButton = {
                TextButton(onClick = {
                    removing = null
                    scope.launch { runCatching { api.meshRemove(d.id) }.onSuccess { loadMesh() }.onFailure { error = it.message } }
                }) { Text(tr("Remove"), color = p.danger) }
            },
            dismissButton = { TextButton(onClick = { removing = null }) { Text(tr("Cancel")) } },
        )
    }
    renaming?.let { d ->
        AlertDialog(
            onDismissRequest = { if (!busy) renaming = null },
            title = { Text(tr("Rename {name}", "name" to d.name)) },
            text = { OutlinedTextField(renameText, { renameText = it }, label = { Text(tr("Name")) }, singleLine = true) },
            confirmButton = {
                TextButton(enabled = !busy && renameText.isNotBlank() && renameText.trim() != d.name, onClick = {
                    val next = renameText.trim()
                    scope.launch {
                        busy = true
                        runCatching { api.meshRename(d.id, next) }
                            .onSuccess { renaming = null; loadMesh(); loadPlaces() }
                            .onFailure { error = it.message }
                        busy = false
                    }
                }) { Text(tr("Rename")) }
            },
            dismissButton = { TextButton(onClick = { renaming = null }, enabled = !busy) { Text(tr("Cancel")) } },
        )
    }
}

private fun groupName(kind: String): String = when (kind) {
    "server" -> "Servers"
    "computer" -> "Computers"
    "phone" -> "Phones"
    else -> "SSH environments"
}

@Composable
private fun EnvDeviceRows(
    device: EnvMap.EnvDevice, actions: List<String>, onAction: (String) -> Unit,
    onSelect: () -> Unit = {}, detail: Boolean = false,
) {
    val p = LocalPalette.current
    var menu by remember { mutableStateOf(false) }
    fun label(action: String): String = when (action) {
        "use" -> if (device.isDefault) tr("Used for new chats") else tr("Use for new chats")
        "switch" -> tr("Switch to {name}", "name" to device.name)
        "rename" -> tr("Rename")
        else -> tr("Remove")
    }
    // The web's icon columns (web/Places.tsx): a state dot, the name with under it only what is wrong (red) or since
    // when a device is away, then fixed cells: new chats start here, runs agents, free memory, running chats; a long
    // press on a cell says it in words.
    val offline = device.state == "offline"
    val sub = when {
        device.error != null -> tr("Not reachable") + (device.error.takeIf { it.isNotBlank() }?.let { " · $it" } ?: "")
        device.me -> device.netName
        device.place == null && offline -> tr("Offline")
        else -> device.ssh ?: device.host
    }
    val stateTip = when (device.state) {
        "working" -> if (device.tasks == 1) tr("Working · 1 chat") else tr("Working · {n} chats", "n" to device.tasks)
        "online" -> tr("Online")
        "offline" -> tr("Offline")
        else -> null
    }
    Panel {
        CellRow(
            if (device.me) tr("This device") else device.name,
            modifier = if (detail) Modifier else Modifier.clickable(onClick = onSelect),
            sub = sub, bad = device.error != null,
            lead = {
                Tip(stateTip) {
                    Dot(when { device.error != null -> DotTone.bad; device.state == "working" || device.state == "online" -> DotTone.ok; offline -> DotTone.wait; else -> DotTone.muted },
                        label = stateTip)
                }
            },
        ) {
            IconCell(if (device.isDefault) tr("New chats start here") else null, if (device.isDefault) LineIcons.Plus else null)
            val runs = device.kind == "computer" && device.place != null && !offline && device.error == null
            IconCell(if (runs) tr("Runs agents") else null, if (runs) LineIcons.Play else null)
            val mem = device.memMb
            NumCell(mem?.let { tr("{n} GB", "n" to Math.round(it / 1024)) },
                mem?.let { tr("{n} GB free", "n" to String.format(java.util.Locale.US, "%.1f", it / 1024)) }, LineIcons.Memory)
            val chats = device.place != null && device.error == null
            NumCell(if (chats) device.tasks.toString() else null,
                if (device.tasks == 1) tr("1 chat") else tr("{n} chats", "n" to device.tasks), LineIcons.Message)
            if (!detail && actions.isNotEmpty()) Box {
                IconButton(onClick = { menu = true }, Modifier.size(Cell.SIZE)) { Icon(Icons.Filled.MoreVert, tr("Actions"), Modifier.size(18.dp)) }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    actions.forEach { action ->
                        DropdownMenuItem(text = { Text(label(action), color = if (action == "remove") p.danger else p.ink) },
                            enabled = action != "use" || !device.isDefault, onClick = { menu = false; onAction(action) })
                    }
                }
            } else Box(Modifier.size(Cell.SIZE))
        }
        if (detail) actions.forEach { action ->
            TextButton(onClick = { onAction(action) }, enabled = action != "use" || !device.isDefault) {
                Text(label(action), color = if (action == "remove") p.danger else p.ink)
            }
        }
    }
}

internal fun qrBitmap(text: String): Bitmap {
    val m = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0, mapOf(EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.M, EncodeHintType.MARGIN to 2))
    val scale = 8
    val bmp = Bitmap.createBitmap(m.width * scale, m.height * scale, Bitmap.Config.ARGB_8888)
    for (y in 0 until m.height) for (x in 0 until m.width) {
        val c = if (m.get(x, y)) android.graphics.Color.BLACK else android.graphics.Color.WHITE
        for (dy in 0 until scale) for (dx in 0 until scale) bmp.setPixel(x * scale + dx, y * scale + dy, c)
    }
    return bmp
}
