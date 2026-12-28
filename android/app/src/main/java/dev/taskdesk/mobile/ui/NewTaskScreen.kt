package dev.taskdesk.mobile.ui

import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuAnchorType
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TimePicker
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.taskdesk.mobile.ModelOptions
import dev.taskdesk.mobile.ModelRows
import dev.taskdesk.mobile.Project
import dev.taskdesk.mobile.RepeatSchedule
import dev.taskdesk.mobile.Store
import dev.taskdesk.mobile.api.Folder
import dev.taskdesk.mobile.api.Model
import dev.taskdesk.mobile.api.Place
import dev.taskdesk.mobile.api.ProviderUsage
import dev.taskdesk.mobile.tr
import kotlinx.serialization.json.JsonPrimitive
import java.time.ZoneId

/**
 * New task: what to do, the project (or New project…), Repeat on a schedule, the folder (searchable or typed path),
 * where it runs and the model (ModelSheet, with the model's options).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NewTaskScreen(
    folders: List<Folder>,
    places: List<Place>,
    models: List<Model>,
    providers: List<ProviderUsage>,
    favorites: List<ModelRows.Pick>,
    onToggleFavorite: (ModelRows.Pick) -> Unit,
    sending: Boolean,
    error: String?,
    offline: Boolean,
    voiceOn: Boolean,
    shared: Store.Shared?,
    incognitoOn: Boolean = false,
    /** Developer (Settings › Optional features, PersonalPrefs.developer): off, no Folder, Runs on or Model here; the task
     *  starts with the Automatic folder, the default place and the default model (web NewSession `developer`). */
    developer: Boolean = true,
    /** Back without Start, with the text and files the box holds then (a waiting draft it took waits again with them). */
    onBack: (text: String, files: List<android.net.Uri>) -> Unit,
    onDictate: (ByteArray, (String) -> Unit) -> Unit,
    onStart: (NewTask) -> Unit,
    /** A voice task that went out after a retry here: open it. */
    onOpenTask: (String) -> Unit = {},
    /** New task in a project (a project heading or page): the title names it and the task goes into it. */
    project: Project? = null,
    /** All projects of the person, for picking one or creating a new project. */
    projects: List<Project> = emptyList(),
    /** Create a new project inline and return its id. */
    onCreateProject: (suspend (name: String, cwd: String, instructions: String, icon: String?, color: String?) -> String?)? = null,
    /** More new tasks that did not start wait for the next New task (web NewSession's hint). */
    moreWaiting: Boolean = false,
    /** Folders and places still load: Runs on shows its place shimmering instead of nothing. */
    loading: Boolean = false,
    /** False until the model list answered: the model picker shows loading rows until then. */
    modelsLoaded: Boolean = true,
    hireApi: dev.taskdesk.mobile.api.Api? = null,
    bots: List<dev.taskdesk.mobile.api.BotStats> = emptyList(),
    /** Opened from Scheduled ("New scheduled chat"): start with Repeat enabled. */
    startRepeat: Boolean = false,
    /** Optional API client for `@` folder reference lookup. */
    api: dev.taskdesk.mobile.api.Api? = null,
    /** Dictations into this box that failed: the error above the box has Try again and × (Store.dictateInto). */
    failedDictations: dev.taskdesk.mobile.FailedDictations? = null,
) {
    val p = LocalPalette.current
    val ctx = androidx.compose.ui.platform.LocalContext.current
    val outbox by dev.taskdesk.mobile.VoiceOutbox.items.collectAsState()
    val unsentTasks = outbox.filter { it.newTask != null && !it.sent && it.failed != null }
    var prompt by rememberSaveable { mutableStateOf(shared?.text.orEmpty()) }
    var files by rememberSaveable(stateSaver = FilesSaver) { mutableStateOf(shared?.uris.orEmpty()) }
    // "" = the default model, "auto" = Automatic, else "<provider>\u0000<model>".
    var model by rememberSaveable { mutableStateOf("") }
    // The picked model's options (reasoning, speed, …); a new model starts with its defaults.
    var traits by remember { mutableStateOf<Map<String, JsonPrimitive>>(emptyMap()) }
    var picking by rememberSaveable { mutableStateOf(false) }
    var pickingFolder by rememberSaveable { mutableStateOf(false) }
    var pickingRepeat by rememberSaveable { mutableStateOf(false) }
    var projectMenu by remember { mutableStateOf(false) }
    var creatingProject by rememberSaveable { mutableStateOf(false) }
    var pickedProjectId by rememberSaveable(project?.id) { mutableStateOf(project?.id) }
    var repeatSchedule by rememberSaveable(startRepeat, stateSaver = RepeatSchedule.Saver) { mutableStateOf(if (startRepeat) dev.taskdesk.mobile.RepeatSchedule.WEEKDAY_DEFAULT else dev.taskdesk.mobile.RepeatSchedule.OFF) }
    var folderRef by remember { mutableStateOf(false) }
    var folderRefFromAt by remember { mutableStateOf(false) }

    val activeProject = pickedProjectId?.let { id -> projects.firstOrNull { it.id == id } ?: project?.takeIf { it.id == id } }
    // New task's recording lives in Recordings, not here: leaving this screen never ends it (the RecordingPill shows it).
    ShowsRecordingBox(dev.taskdesk.mobile.RecordOwner.NEW_TASK)
    val rec = Recordings.of(dev.taskdesk.mobile.RecordOwner.NEW_TASK)
    // Voice messages sent on a chat that repeats, on their way into the box as words: it says why the chat did not start, and Start waits.
    var refused by remember { mutableIntStateOf(0) }
    val waits = refused > 0 && repeatSchedule.needsWords
    fun toBox(wav: ByteArray, done: () -> Unit = {}) {
        Recordings.end()
        onDictate(wav) { t -> done(); if (t.isNotBlank()) prompt = if (prompt.isBlank()) t else prompt.trimEnd() + " " + t }
    }
    // "auto": Dreamshift picks the folder from the task, or makes a new one. The default for every new task.
    var cwd by rememberSaveable { mutableStateOf(NewTask.AUTO) }
    var place by rememberSaveable { mutableStateOf<String?>(null) }
    // Developer off: what is sent, whatever was picked before the switch went off.
    val sendCwd = if (developer) cwd else NewTask.AUTO
    val sendModel = if (developer) model else ""
    val sendTraits = if (developer) traits else emptyMap()
    // Incognito: the agent runs in an empty box and knows nothing of the person. No folder, no place.
    var incognito by rememberSaveable { mutableStateOf(false) }
    val isIncognito = incognito && incognitoOn
    LaunchedEffect(places) { if (place == null) place = (places.firstOrNull { it.default } ?: places.firstOrNull())?.id }
    val leave = { onBack(prompt, files) }
    androidx.activity.compose.BackHandler { leave() }
    var hire by rememberSaveable { mutableStateOf(false) }
    if (hire && hireApi != null) HireBot(hireApi, bots, prompt, { hire = false }) { hire = false; onOpenTask(it) }
    Scaffold(
        modifier = Modifier.fileDrop(true) { dropped -> files = files + dropped.filterNot { it in files } },
        containerColor = p.bg,
        topBar = {
            TopAppBar(
                title = { Text(if (activeProject != null && !isIncognito) tr("New chat in {project}", "project" to activeProject.name) else tr("New chat"), fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                navigationIcon = { IconButton(onClick = leave) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("Back")) } },
                actions = {
                    if (hireApi != null && !incognito && files.isEmpty() && project == null) {
                        androidx.compose.material3.TextButton(enabled = !offline && !sending, onClick = { hire = true }) { Text(tr("Hire a Bot")) }
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = p.bg),
            )
        },
    ) { pad ->
        Column(Modifier.padding(pad).fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            // Voice tasks that did not start (VoiceOutbox.kt): the recording is kept here with Send and Delete.
            unsentTasks.forEach { o ->
                val secs = o.seconds.toInt()
                Row(Modifier.fillMaxWidth().background(p.surface, androidx.compose.foundation.shape.RoundedCornerShape(12.dp)).padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
                        Text(tr("New chat by voice · {time}", "time" to "${secs / 60}:${"%02d".format(secs % 60)}"), color = p.ink)
                        Text(tr("Not sent: {error}", "error" to o.failed), style = MaterialTheme.typography.labelSmall, color = p.danger, maxLines = 2)
                    }
                    TextButton(onClick = { dev.taskdesk.mobile.VoiceOutbox.retry(ctx, o.id) { err -> if (err == null) onOpenTask(o.taskId) } }, enabled = !offline) { Text(tr("Send")) }
                    TextButton(onClick = { dev.taskdesk.mobile.VoiceOutbox.discard(o.id) }) { Text(tr("Delete")) }
                }
            }
            val r = rec?.recorder
            val said: (String) -> Unit = { t -> if (t.isNotBlank()) prompt = if (prompt.isBlank()) t else prompt.trimEnd() + " " + t }
            val box = dev.taskdesk.mobile.RecordOwner.NEW_TASK
            failedDictations?.error(box)?.let { e ->
                DictationFailedRow(e, onRetry = { failedDictations.retry(box).forEach { onDictate(it, said) } }, onClose = { failedDictations.clear(box) })
            }
            if (rec != null && r != null) {
                RecordingBar(r, rec.level, onCancel = Recordings::end,
                    onText = { wav -> toBox(wav) },
                    onSend = { wav ->
                        if (repeatSchedule.needsWords) { refused++; toBox(wav) { refused-- } }
                        else { Recordings.end(); onStart(NewTask(prompt, sendCwd, place, sendModel, files, wav, isIncognito, sendTraits, if (isIncognito) null else activeProject?.id)) }
                    },
                    live = rec.live, started = rec.started)
            } else {
                OutlinedTextField(
                    value = prompt,
                    onValueChange = { next ->
                        val grew = next.length == prompt.length + 1
                        prompt = next
                        if (grew && dev.taskdesk.mobile.FolderRefs.atTrigger(next) && api != null && !offline && !(incognito && incognitoOn && project == null)) {
                            folderRefFromAt = true
                            folderRef = true
                        }
                    },
                    label = { Text(tr("What should the agent do?")) },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 140.dp),
                )
                // An added image only goes into the attachments, never as "[image #n]" into the text.
                val addFiles: (List<Uri>) -> Unit = { next -> files = next }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    AttachButton(files, addFiles, enabled = !offline, onFolderRef = if (api != null && !offline && !(incognito && incognitoOn && project == null)) ({ folderRefFromAt = false; folderRef = true }) else null)
                    if (voiceOn) MicButton(!offline && !sending && Recordings.owner.mayStart(dev.taskdesk.mobile.RecordOwner.NEW_TASK), false) { Recordings.start(ctx, dev.taskdesk.mobile.RecordOwner.NEW_TASK) }
                }
                FileChips(files, { files = it }, onRemoveImage = { n -> prompt = dev.taskdesk.mobile.Attachments.dropRef(prompt, n) })
            }
            if (waits) Notice(NoticeTone.danger) { Text(tr("A chat that repeats needs written words: wait for the dictated text, or turn Repeat off.")) }
            if (!isIncognito) {
                Box(Modifier.fillMaxWidth()) {
                    OutlinedTextField(
                        value = repeatSchedule.words { k, v -> tr(k, *v) },
                        onValueChange = {},
                        readOnly = true,
                        singleLine = true,
                        label = { Text(tr("Repeat")) },
                        trailingIcon = { Icon(Icons.Filled.ArrowDropDown, null) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Box(Modifier.matchParentSize().padding(top = 8.dp).clickable { pickingRepeat = true })
                }
                if (repeatSchedule.kind != dev.taskdesk.mobile.RepeatSchedule.Kind.OFF) {
                    Text(tr("First run starts now, then it repeats on this schedule."), style = MaterialTheme.typography.bodySmall, color = p.inkFaint)
                }
            }
            if (incognitoOn) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f).padding(end = 12.dp)) {
                        Text(tr("Incognito"))
                        Text(
                            if (incognito) tr("The agent runs in an empty box. It knows nothing of you, your files, memory or connectors, and nothing of the server.")
                            else tr("An agent that knows nothing of you."),
                            style = MaterialTheme.typography.bodySmall, color = p.inkFaint,
                        )
                    }
                    Switch(incognito, { on ->
                        incognito = on
                        if (on) {
                            pickedProjectId = null
                            repeatSchedule = repeatSchedule.copy(kind = dev.taskdesk.mobile.RepeatSchedule.Kind.OFF)
                        }
                    })
                }
            }
            if (!isIncognito) {
                // Project picker (No project, existing projects, or New project…)
                Box(Modifier.fillMaxWidth()) {
                    OutlinedTextField(
                        value = activeProject?.name ?: tr("No project"),
                        onValueChange = {},
                        readOnly = true,
                        singleLine = true,
                        label = { Text(tr("Project")) },
                        leadingIcon = { Icon(Glyphs.Folder, null, tint = p.inkMuted, modifier = Modifier.size(20.dp)) },
                        trailingIcon = { Icon(Icons.Filled.ArrowDropDown, null) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Box(Modifier.matchParentSize().padding(top = 8.dp).clickable { projectMenu = true })
                    DropdownMenu(expanded = projectMenu, onDismissRequest = { projectMenu = false }) {
                        DropdownMenuItem(
                            text = { Text(tr("No project")) },
                            leadingIcon = { if (activeProject == null) Icon(Icons.Filled.Check, null) else Spacer(Modifier.size(24.dp)) },
                            onClick = { pickedProjectId = null; projectMenu = false },
                        )
                        projects.forEach { proj ->
                            DropdownMenuItem(
                                text = { Text(proj.name) },
                                leadingIcon = { if (activeProject?.id == proj.id) Icon(Icons.Filled.Check, null) else Spacer(Modifier.size(24.dp)) },
                                onClick = { pickedProjectId = proj.id; projectMenu = false },
                            )
                        }
                        if (onCreateProject != null && !offline) {
                            HorizontalDivider()
                            DropdownMenuItem(
                                text = { Text(tr("New project…")) },
                                leadingIcon = { Icon(Icons.Filled.Add, null) },
                                onClick = { projectMenu = false; creatingProject = true },
                            )
                        }
                    }
                }
            }
            if (developer && !isIncognito) {
                val folderDisplay = if (cwd == NewTask.AUTO) tr("Automatic") else cwd.trimEnd('/').substringAfterLast('/').ifEmpty { cwd }
                Box(Modifier.fillMaxWidth()) {
                    OutlinedTextField(
                        value = folderDisplay,
                        onValueChange = {},
                        readOnly = true,
                        singleLine = true,
                        label = { Text(tr("Folder")) },
                        trailingIcon = { Icon(Icons.Filled.ArrowDropDown, null) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Box(Modifier.matchParentSize().padding(top = 8.dp).clickable { pickingFolder = true })
                }
                val projectCwd = activeProject?.cwd?.takeIf { it.isNotBlank() }
                if (cwd == NewTask.AUTO) Text(
                    if (projectCwd != null) tr("Starts in the project's folder: {path}", "path" to projectCwd) else tr("Dreamshift picks the folder from the chat, or makes a new one."),
                    style = MaterialTheme.typography.bodySmall, color = p.inkFaint,
                ) else Text(cwd, style = MaterialTheme.typography.bodySmall, color = p.inkFaint)
                if (places.isNotEmpty()) Picker(tr("Runs on"), places.map { it.id to it.name }, place ?: "", icon = { id -> PlaceIcon(places.firstOrNull { it.id == id }) }) { place = it }
                else if (loading) Skeleton(height = 56.dp, radius = 4.dp)
                ModelField(model, traits, models, providers) { picking = true }
            }
            if (offline) Text(tr("Offline · view only"), color = p.inkFaint, style = MaterialTheme.typography.bodySmall)
            (error ?: shared?.why)?.let { Text(it, color = p.danger, style = MaterialTheme.typography.bodySmall) }
            if (moreWaiting) Text(if (prompt.isBlank()) tr("Reopen New chat to recover the saved draft.") else tr("Send or clear this draft, then reopen New chat to recover the previous one."), color = p.inkMuted, style = MaterialTheme.typography.bodySmall)
            Button(
                onClick = {
                    val isIncognito = incognito && incognitoOn && activeProject == null
                    val cron = if (isIncognito) null else repeatSchedule.toCron()
                    val tz = if (cron != null) ZoneId.systemDefault().id else null
                    onStart(NewTask(prompt, sendCwd, place, sendModel, files, null, isIncognito, sendTraits, if (isIncognito) null else activeProject?.id, cron, tz))
                },
                enabled = (prompt.isNotBlank() || files.isNotEmpty()) && sendCwd.isNotBlank() && !sending && !offline && !waits,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(if (sending) tr("Starting…") else tr("Start##verb"), Modifier.busy(sending))
            }
        }
    }
    if (pickingRepeat) {
        RepeatPickerSheet(initial = repeatSchedule, edit = false, onSave = { repeatSchedule = it }, onDismiss = { pickingRepeat = false })
    }
    if (folderRef && api != null) {
        val base = if (cwd == NewTask.AUTO) project?.cwd.orEmpty() else cwd
        FolderRefPicker(api, base, onPick = { label ->
            prompt = dev.taskdesk.mobile.FolderRefs.insertFolder(prompt, label, folderRefFromAt)
            folderRefFromAt = false
        }, onDismiss = { folderRef = false; folderRefFromAt = false })
    }
    if (picking) {
        val n = NewTask("", "", null, model, emptyList(), null)
        ModelSheet(ModelRows.Pick(n.provider ?: "", n.modelId ?: ""), models, providers, favorites, onToggleFavorite, onDismiss = { picking = false },
            traits = traits, onTraits = { traits = it }, loaded = modelsLoaded) { prov, m ->
            picking = false
            val next = if (prov == "auto") "auto" else prov + "\u0000" + m.orEmpty()
            if (next != model) traits = emptyMap()
            model = next
        }
    }
    if (pickingFolder) {
        FolderSearchDialog(
            title = tr("Folder"),
            folders = folders,
            current = cwd,
            noneLabel = tr("Automatic"),
            noneValue = NewTask.AUTO,
            onPick = { picked -> cwd = picked ?: NewTask.AUTO; pickingFolder = false },
            onDismiss = { pickingFolder = false },
        )
    }
    if (creatingProject && onCreateProject != null) {
        ProjectEditDialog(
            project = null,
            folders = folders,
            onDismiss = { creatingProject = false },
            onSave = { name, projCwd, instructions, icon, color ->
                val id = onCreateProject(name, projCwd, instructions, icon, color)
                if (id != null) pickedProjectId = id
                creatingProject = false
            },
        )
    }
}

/** New task's model as a field like the others: "Default", or the provider's logo, the model and its options
 *  ("Opus 5.6 · Medium"). A tap opens the model picker (ModelSheet), the same as a task's. */
@Composable
private fun ModelField(model: String, traits: Map<String, JsonPrimitive>, models: List<Model>, providers: List<ProviderUsage>, onClick: () -> Unit) {
    val p = LocalPalette.current
    val n = NewTask("", "", null, model, emptyList(), null)
    val pick = ModelRows.Pick(n.provider ?: "", n.modelId ?: "")
    val m = models.firstOrNull { it.provider == pick.provider && it.id == pick.model }
    val provider = ProviderUsage.agentOf(pick.provider, providers)
    val detail = ModelOptions.detail(optionsOf(models, pick), traits).split(" · ").filter { it.isNotEmpty() }.joinToString(" · ") { tr(it) }
    val name = when (model) { "" -> tr("Default"); "auto" -> tr("Automatic"); else -> m?.label?.ifBlank { null } ?: pick.model }
    // The same outlined field as Folder and Runs on; a layer on top takes the tap (a read-only field keeps its own).
    Box(Modifier.fillMaxWidth()) {
        OutlinedTextField(
            value = if (detail.isEmpty()) name else "$name · $detail",
            onValueChange = {},
            readOnly = true,
            singleLine = true,
            label = { Text(tr("Model")) },
            leadingIcon = when {
                model == "auto" -> ({ Icon(Icons.Filled.Refresh, null, tint = p.ink, modifier = Modifier.size(IconSize.row)) })
                provider != null -> ({ ProviderLogo(ModelRows.logoKey(ModelRows.Provider(provider.id, provider.name, provider.kind, provider.ready, provider.agent)), 20) })
                else -> null
            },
            trailingIcon = { Icon(Icons.Filled.ArrowDropDown, null) },
            modifier = Modifier.fillMaxWidth(),
        )
        Box(Modifier.matchParentSize().padding(top = 8.dp).clickable(onClick = onClick)
            .semantics { contentDescription = listOf(tr("Model"), name, detail).filter { it.isNotEmpty() }.joinToString(", ") })
    }
}

/** What New task starts: `model` "" (the default), "auto", or provider + NUL + model; `traits` the model's options;
 *  `cwd` "auto" lets Dreamshift pick the folder. An incognito task has no folder, place or model of its own. */
data class NewTask(
    val prompt: String,
    val cwd: String,
    val place: String?,
    val model: String,
    val files: List<Uri>,
    val voice: ByteArray?,
    val incognito: Boolean = false,
    val traits: Map<String, JsonPrimitive> = emptyMap(),
    val projectId: String? = null,
    val repeatCron: String? = null,
    val tz: String? = null,
) {
    companion object { const val AUTO = "auto" }
    val provider: String? get() = when (model) { "" -> null; "auto" -> "auto"; else -> model.substringBefore('\u0000') }
    val modelId: String? get() = when (model) { "" -> null; "auto" -> "auto"; else -> model.substringAfter('\u0000') }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Picker(label: String, items: List<Pair<String, String>>, value: String, icon: (@Composable (String) -> Unit)? = null, onPick: (String) -> Unit) {
    var open by rememberSaveable { mutableStateOf(false) }
    ExposedDropdownMenuBox(expanded = open, onExpandedChange = { open = it }) {
        OutlinedTextField(
            value = items.firstOrNull { it.first == value }?.second ?: value,
            onValueChange = {},
            readOnly = true,
            label = { Text(label) },
            // Each place with its kind icon, as on Environments (red while it cannot be reached).
            leadingIcon = icon?.let { i -> { i(value) } },
            trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(open) },
            modifier = Modifier.fillMaxWidth().menuAnchor(MenuAnchorType.PrimaryNotEditable),
        )
        ExposedDropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            items.forEach { (id, name) -> DropdownMenuItem(text = { Text(name) }, leadingIcon = icon?.let { i -> { i(id) } }, onClick = { onPick(id); open = false }) }
        }
    }
}
