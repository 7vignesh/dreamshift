package dev.taskdesk.mobile.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.taskdesk.mobile.KeyHints
import dev.taskdesk.mobile.PhoneKeys
import dev.taskdesk.mobile.SettingsTree
import dev.taskdesk.mobile.Wide
import dev.taskdesk.mobile.api.KeybindingAction
import dev.taskdesk.mobile.api.KeybindingAsk
import dev.taskdesk.mobile.api.KeybindingList
import dev.taskdesk.mobile.tr
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json

private val keybindingsJson = Json { ignoreUnknownKeys = true }

/** Settings › Keybindings: Shortcut hints (this device), search, and the person's own keys synced across every device. */
@Composable
internal fun KeybindingsPage(
    call: (suspend (String, String, Map<String, Any?>?) -> String)?,
    offline: Boolean,
    demo: Boolean,
    onBack: () -> Unit,
) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val hints by KeyHints.on(ctx).collectAsState()
    val p = LocalPalette.current
    var query by remember { mutableStateOf("") }
    var actions by remember { mutableStateOf<List<KeybindingAction>>(emptyList()) }
    var loaded by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var editing by remember { mutableStateOf<KeybindingAction?>(null) }
    var draft by remember { mutableStateOf("") }
    var initialDraft by remember { mutableStateOf("") }
    var saving by remember { mutableStateOf(false) }
    var asking by remember { mutableStateOf<KeybindingAsk?>(null) }

    LaunchedEffect(call, demo) {
        if (call == null || demo) return@LaunchedEffect
        runCatching { keybindingsJson.decodeFromString(KeybindingList.serializer(), call("/api/keybindings", "GET", null)) }
            .onSuccess { actions = it.actions; loaded = true; error = null }
            .onFailure { error = it.message ?: it.toString() }
    }

    val hasChanged = actions.any { it.changed }
    val q = query.trim().lowercase()
    val filtered = remember(actions, q) {
        if (q.isEmpty()) actions
        else actions.filter { a ->
            tr(a.label).lowercase().contains(q)
                || a.label.lowercase().contains(q)
                || tr(a.group).lowercase().contains(q)
                || (a.note?.let { tr(it).lowercase().contains(q) } == true)
                || a.keys.joinToString(" ").lowercase().contains(q)
                || (a.fixed?.lowercase()?.contains(q) == true)
        }
    }
    val groups = remember(filtered) {
        val out = LinkedHashMap<String, MutableList<KeybindingAction>>()
        for (a in filtered) out.getOrPut(a.group) { mutableListOf() }.add(a)
        out.entries.map { it.key to it.value.toList() }
    }
    val fallback = remember(q) {
        if (q.isEmpty()) PhoneKeys.all
        else PhoneKeys.all.filter { k ->
            tr(k.label).lowercase().contains(q) || k.label.lowercase().contains(q) || k.keys.joinToString(" ").lowercase().contains(q)
        }
    }

    fun saveKey(id: String, keys: String?, take: List<String>? = null) {
        if (call == null || saving) return
        saving = true
        val body = mapOf("id" to id, "keys" to keys) + (if (take != null) mapOf("take" to take) else emptyMap())
        scope.launch {
            runCatching { keybindingsJson.decodeFromString(KeybindingList.serializer(), call("/api/keybindings", "POST", body)) }
                // Taken by other actions: the edit dialog stays and asks first, like the web.
                .onSuccess { actions = it.actions; loaded = true; error = null; if (it.ask != null) asking = it.ask else editing = null }
                .onFailure { error = it.message ?: it.toString(); editing = null }
            saving = false
        }
    }

    fun resetKeybindings() {
        if (call == null || saving) return
        saving = true
        scope.launch {
            runCatching { keybindingsJson.decodeFromString(KeybindingList.serializer(), call("/api/keybindings", "POST", mapOf("reset" to true))) }
                .onSuccess { actions = it.actions; loaded = true; error = null }
                .onFailure { error = it.message ?: it.toString() }
            saving = false
        }
    }

    SettingsPage(
        title = tr(SettingsTree.section("keybindings").key),
        onBack = onBack,
        actions = {
            if (hasChanged && !offline && call != null) {
                TextButton(onClick = ::resetKeybindings, enabled = !saving) { Text(tr("Reset all")) }
            }
        },
    ) { pad ->
        LazyColumn(Modifier.padding(pad).fillMaxSize()) {
            item { Spacer8() }
            item { SwitchRow(tr(SettingsTree.Keys.HINTS), tr("After a tap on a main action (Archive, Later, New chat, …) with a keyboard connected, its key shows for a moment; rarely, and no more once you use the key; this device"), hints, true) { KeyHints.setOn(ctx, it) } }
            item {
                OutlinedTextField(
                    value = query,
                    onValueChange = { query = it },
                    singleLine = true,
                    placeholder = { Text(tr("Search keys")) },
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                )
            }
            if (error != null) {
                item {
                    Text(error.orEmpty(), color = p.danger, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp))
                }
            }
            if (loaded && actions.isNotEmpty()) {
                if (groups.isEmpty()) {
                    item {
                        Text(tr("No matching keys"), color = p.inkMuted, modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp))
                    }
                } else {
                    groups.forEach { (group, rows) ->
                        item(key = "hdr-$group") {
                            Text(
                                tr(group),
                                style = MaterialTheme.typography.labelMedium,
                                color = p.inkFaint,
                                modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 4.dp),
                            )
                        }
                        items(rows, key = { it.id }) { a ->
                            val canEdit = a.fixed == null && !offline && call != null
                            val value = a.fixed ?: if (a.keys.isEmpty()) tr("No key") else a.keys.joinToString("  ") // i18n-ignore: keys
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .then(if (canEdit) Modifier.clickable { initialDraft = a.keys.firstOrNull().orEmpty(); draft = initialDraft; error = null; editing = a } else Modifier)
                                    .padding(horizontal = 16.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(tr(a.label), color = p.ink)
                                    if (!a.note.isNullOrEmpty()) {
                                        Text(tr(a.note), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
                                    }
                                }
                                Text(
                                    value,
                                    fontFamily = FontFamily.Monospace,
                                    fontWeight = if (a.changed) FontWeight.SemiBold else FontWeight.Normal,
                                    color = if (a.changed) p.ink else p.inkMuted,
                                )
                            }
                        }
                    }
                }
            } else {
                fallback.forEach { k ->
                    item(key = k.id) {
                        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp)) {
                            Text(tr(k.label), color = p.ink, modifier = Modifier.weight(1f))
                            // Ctrl is Android's ⌘ (the cases' notation).
                            val keys = if (k.id == "cards.pick") "1 – 9" else k.keys.joinToString("  ") { it.replace("⌘", "Ctrl+") } // i18n-ignore: keys
                            Text(keys, color = p.inkMuted)
                        }
                    }
                }
                item { SetFoot(tr("A key without Ctrl does nothing while you type in a text field. Meta+/ lists the keys too.")) }
            }
        }
    }

    val active = editing
    if (active != null) {
        AlertDialog(
            onDismissRequest = { if (!saving) editing = null },
            title = { Text(tr("Change the key")) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(tr(active.label), style = MaterialTheme.typography.bodyMedium, color = p.ink)
                    OutlinedTextField(
                        value = draft,
                        onValueChange = { draft = it },
                        singleLine = true,
                        placeholder = { Text(tr("Key shortcut (e.g. ⇧⌘J or G X)")) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Text(
                        tr("Write keys with ⌃ ⌥ ⇧ ⌘ and one key, or two letters like G X. Leave empty for no key."),
                        style = MaterialTheme.typography.bodySmall,
                        color = p.inkMuted,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TextButton(onClick = { saveKey(active.id, "") }, enabled = !saving) { Text(tr("No key")) }
                        if (active.changed) {
                            TextButton(onClick = { saveKey(active.id, null) }, enabled = !saving) { Text(tr("Back to default")) }
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    val trimmed = draft.trim()
                    // An action with several default keys shows them as alternatives; saving the prefilled first key
                    // unchanged must keep all its defaults, not replace them with a single custom key.
                    val keepDefaults = !active.changed && active.keys.size > 1 && trimmed == initialDraft.trim()
                    saveKey(active.id, if (keepDefaults) null else trimmed)
                }, enabled = !saving) { Text(tr("Save")) }
            },
            dismissButton = {
                TextButton(onClick = { editing = null }, enabled = !saving) { Text(tr("Cancel")) }
            },
        )
    }

    // Like the web: a key another action uses is taken over only after a yes.
    val ask = asking
    if (ask != null) {
        val names = ask.taken.joinToString(", ") { id -> actions.firstOrNull { it.id == id }?.let { tr(it.label) } ?: id }
        AlertDialog(
            onDismissRequest = { asking = null },
            text = { Text(tr("{keys} is used by {names}.", "keys" to ask.keys, "names" to names), color = p.ink) },
            confirmButton = {
                TextButton(onClick = { asking = null; saveKey(ask.id, if (ask.reset) null else ask.keys, ask.taken) }, enabled = !saving) { Text(tr("Use it here")) }
            },
            dismissButton = {
                TextButton(onClick = { asking = null }) { Text(tr("Cancel")) }
            },
        )
    }
}

/** The shortcut hint's pill (web/KeyHint.tsx): "Next time: E to archive", for 2.6 s. */
@Composable
internal fun KeyHintPill(modifier: Modifier, bottomBar: Boolean = false) {
    val h by KeyHints.shown.collectAsState()
    val p = LocalPalette.current
    LaunchedEffect(h) { if (h != null) { delay(2_600); KeyHints.shown.value = null } }
    AnimatedVisibility(h != null, modifier.navigationBarsPadding().padding(bottom = Wide.keyHintBottomDp(bottomBar).dp), enter = fadeIn(), exit = fadeOut()) {
        val (key, say) = h ?: ("" to "")
        Text(
            tr("Next time: {key} {say}", "key" to key, "say" to tr(say)),
            color = p.onInk,
            style = MaterialTheme.typography.labelLarge,
            modifier = Modifier.background(p.ink, RoundedCornerShape(50)).padding(horizontal = 14.dp, vertical = 8.dp),
        )
    }
}
