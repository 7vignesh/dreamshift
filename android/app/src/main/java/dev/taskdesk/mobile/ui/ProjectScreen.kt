package dev.taskdesk.mobile.ui

import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.taskdesk.mobile.Project
import dev.taskdesk.mobile.Projects
import dev.taskdesk.mobile.Unread
import dev.taskdesk.mobile.ViewRule
import dev.taskdesk.mobile.api.Api
import dev.taskdesk.mobile.api.Folder
import dev.taskdesk.mobile.api.TaskItem
import dev.taskdesk.mobile.tr
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * A project's page (the desktop's web/ProjectPage.tsx): its default folder and instructions,
 * its chats (active, newest first) and archived ones, reference text files, Project settings and Remove project.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ProjectScreen(
    project: Project,
    load: suspend () -> List<TaskItem>,
    loadFiles: suspend () -> List<Api.ProjectFile>,
    onAddFile: suspend (String, String) -> List<Api.ProjectFile>,
    onRemoveFile: suspend (String) -> List<Api.ProjectFile>,
    onEdit: suspend (cwd: String, instructions: String, icon: String?, color: String?) -> Unit,
    onRemove: suspend () -> Unit,
    folders: List<Folder> = emptyList(),
    offline: Boolean,
    /** Who looks (unread is per person). */
    person: String,
    onBack: () -> Unit,
    onOpen: (TaskItem) -> Unit,
    onNew: () -> Unit,
) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var chats by remember(project.id) { mutableStateOf<List<TaskItem>?>(null) }
    var error by remember(project.id) { mutableStateOf<String?>(null) }
    var files by remember(project.id) { mutableStateOf<List<Api.ProjectFile>>(emptyList()) }
    // The files' first answer came: until then a shimmer, and no Add before the 10-file limit is known (web/ProjectPage.tsx).
    var filesLoaded by remember(project.id) { mutableStateOf(false) }
    var filesBusy by remember(project.id) { mutableStateOf(false) }
    var filesError by remember(project.id) { mutableStateOf<String?>(null) }
    var menu by remember { mutableStateOf(false) }
    var editing by rememberSaveable { mutableStateOf(false) }
    var confirmRemove by remember { mutableStateOf(false) }
    var removeError by remember { mutableStateOf<String?>(null) }

    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            filesBusy = true
            filesError = null
            try {
                val bytes = ctx.contentResolver.openInputStream(uri)?.use { it.readBytes() }
                val name = ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                    if (c.moveToFirst()) c.getString(0) else null
                }?.takeIf { it.isNotBlank() } ?: (uri.lastPathSegment?.substringAfterLast('/') ?: "file.txt")
                if (bytes == null || bytes.size > 24_000) {
                    filesError = tr("Choose a non-empty text file under 24 KB.")
                    return@launch
                }
                val text = bytes.toString(Charsets.UTF_8)
                if (text.isBlank() || '\u0000' in text) {
                    filesError = tr("Choose a non-empty text file under 24 KB.")
                    return@launch
                }
                files = onAddFile(name, text)
            } catch (e: Exception) {
                filesError = e.message ?: tr("Failed.")
            } finally {
                filesBusy = false
            }
        }
    }

    // Read now and every 10 s while the page shows (chats work and finish meanwhile).
    LaunchedEffect(project.id) {
        while (true) {
            runCatching { load() }.onSuccess { chats = it; error = null }.onFailure { if (chats == null) error = it.message }
            delay(10_000)
        }
    }
    LaunchedEffect(project.id) {
        runCatching { loadFiles() }
            .onSuccess { files = it; filesLoaded = true; filesError = null }
            .onFailure { filesError = tr("Could not load project files.") }
    }

    Scaffold(
        containerColor = p.bg,
        floatingActionButton = {
            if (!offline) ExtendedFloatingActionButton(onClick = onNew, containerColor = p.ink, contentColor = p.onInk,
                icon = { Icon(Icons.Filled.Add, null) }, text = { Text(tr("New chat"), fontWeight = FontWeight.SemiBold) })
        },
        topBar = {
            TopAppBar(
                title = { Text(project.name, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("Back")) } },
                actions = {
                    if (!offline) Box {
                        IconButton(onClick = { menu = true }) { Icon(Icons.Filled.MoreVert, tr("Project settings")) }
                        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                            DropdownMenuItem(text = { Text(tr("Project settings")) }, onClick = { menu = false; editing = true })
                            DropdownMenuItem(text = { Text(tr("Remove project"), color = p.danger) }, onClick = { menu = false; confirmRemove = true })
                        }
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = p.bg),
            )
        },
    ) { pad ->
        val (active, archived) = Projects.projectChatSplit(chats.orEmpty(), { it.status }, { it.updatedAt })
        LazyColumn(Modifier.padding(pad).fillMaxSize()) {
            project.cwd?.takeIf { it.isNotBlank() }?.let { cwd ->
                item(key = "cwd") { Field(tr("Default working folder"), cwd, mono = true) }
            }
            project.instructions?.takeIf { it.isNotBlank() }?.let { text ->
                item(key = "instructions") { Field(tr("Project instructions"), text, mono = false) }
            }
            val list = chats
            when {
                list == null && error != null -> item(key = "error") {
                    Text(error.orEmpty(), color = p.danger, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(16.dp))
                }
                list == null -> item(key = "loading") {
                    SkeletonRows(3)
                }
                else -> {
                    head("chats", tr("Chats"), active.size)
                    if (active.isEmpty()) item(key = "chats-empty") {
                        Text(tr("No chats in this project yet."), color = p.inkFaint, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
                    }
                    chatRows(active, person, onOpen)
                    if (archived.isNotEmpty()) {
                        head("archived", tr("Archived"), archived.size)
                        chatRows(archived, person, onOpen)
                    }
                }
            }
            head("files", tr("Project files"), files.size)
            if (!filesLoaded && filesError == null) item(key = "files-loading") {
                SkeletonRows(2, meta = false)
            }
            items(files, key = { "file-${it.id}" }) { f ->
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Glyphs.Attach, null, tint = p.inkMuted, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(f.name, color = p.ink, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    IconButton(
                        enabled = !filesBusy && !offline,
                        onClick = {
                            scope.launch {
                                filesBusy = true; filesError = null
                                runCatching { onRemoveFile(f.id) }
                                    .onSuccess { files = it }
                                    .onFailure { filesError = it.message ?: tr("Failed.") }
                                filesBusy = false
                            }
                        },
                    ) {
                        Icon(Icons.Filled.Close, tr("Remove project file {name}", "name" to f.name), tint = p.inkMuted, modifier = Modifier.size(18.dp))
                    }
                }
            }
            item(key = "files-add") {
                Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp).padding(bottom = 84.dp)) {
                    OutlinedButton(
                        enabled = !filesBusy && !offline && (if (filesLoaded) files.size < 10 else filesError != null),
                        onClick = { picker.launch(arrayOf("text/*", "application/json", "application/yaml", "application/x-yaml", "*/*")) },
                    ) {
                        Icon(Icons.Filled.Add, null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(tr("Add a text file (up to 24 KB)"))
                    }
                    Text(tr("Text the project's chats can read, up to 10 files"), style = MaterialTheme.typography.bodySmall, color = p.inkFaint, modifier = Modifier.padding(top = 4.dp))
                    filesError?.let { Text(it, color = p.danger, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 4.dp)) }
                    removeError?.let { Text(it, color = p.danger, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 4.dp)) }
                }
            }
        }
    }

    if (editing) {
        ProjectEditDialog(
            project = project,
            folders = folders,
            onDismiss = { editing = false },
            onSave = { _, cwd, instructions, icon, color ->
                onEdit(cwd, instructions, icon, color)
                editing = false
            },
            onRemove = {
                editing = false
                confirmRemove = true
            },
        )
    }

    if (confirmRemove) {
        AlertDialog(
            onDismissRequest = { confirmRemove = false },
            title = { Text(tr("Remove project {name}", "name" to project.name)) },
            text = { Text(tr("Remove the project (its chats stay)")) },
            confirmButton = {
                TextButton(onClick = {
                    confirmRemove = false
                    scope.launch {
                        runCatching { onRemove() }
                            .onSuccess { onBack() }
                            .onFailure { removeError = it.message ?: tr("Failed.") }
                    }
                }) { Text(tr("Remove project"), color = p.danger) }
            },
            dismissButton = { TextButton(onClick = { confirmRemove = false }) { Text(tr("Cancel")) } },
        )
    }
}

/** Dialog to create a new project or edit an existing project's folder, instructions, icon and color. */
@Composable
fun ProjectEditDialog(
    project: Project? = null,
    folders: List<Folder> = emptyList(),
    onDismiss: () -> Unit,
    onSave: suspend (name: String, cwd: String, instructions: String, icon: String?, color: String?) -> Unit,
    onRemove: (() -> Unit)? = null,
) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    var name by rememberSaveable { mutableStateOf(project?.name.orEmpty()) }
    var cwd by rememberSaveable { mutableStateOf(project?.cwd.orEmpty()) }
    var instructions by rememberSaveable { mutableStateOf(project?.instructions.orEmpty()) }
    var icon by rememberSaveable { mutableStateOf(project?.icon ?: "default") }
    var color by rememberSaveable { mutableStateOf(project?.color ?: "default") }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var pickingFolder by rememberSaveable { mutableStateOf(false) }

    AlertDialog(
        onDismissRequest = { if (!saving) onDismiss() },
        title = { Text(if (project != null) tr("Edit project {name}", "name" to project.name) else tr("New project")) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                if (project == null) {
                    OutlinedTextField(
                        value = name,
                        onValueChange = { if (it.length <= 40) name = it },
                        label = { Text(tr("Project name")) },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                OutlinedTextField(
                    value = cwd,
                    onValueChange = { if (it.length <= 1024) cwd = it },
                    label = { Text(tr("Default working folder")) },
                    placeholder = { Text(tr("Search folders, or type a path")) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (folders.isNotEmpty()) {
                    TextButton(onClick = { pickingFolder = true }) { Text(tr("Folder")) }
                }
                OutlinedTextField(
                    value = instructions,
                    onValueChange = { if (it.length <= 8000) instructions = it },
                    label = { Text(tr("Project instructions")) },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 90.dp),
                )
                Text(tr("Project icon"), style = MaterialTheme.typography.labelMedium, color = p.inkMuted)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    listOf("default" to tr("Folder"), "star" to tr("Star"), "code" to tr("Code")).forEach { (id, label) ->
                        FilterChip(selected = icon == id, onClick = { icon = id }, label = { Text(label) })
                    }
                }
                Text(tr("Project color"), style = MaterialTheme.typography.labelMedium, color = p.inkMuted)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    listOf("default" to tr("Default"), "green" to tr("Green"), "amber" to tr("Amber")).forEach { (id, label) ->
                        FilterChip(selected = color == id, onClick = { color = id }, label = { Text(label) })
                    }
                }
                error?.let { Text(it, color = p.danger, style = MaterialTheme.typography.bodySmall) }
                if (project != null && onRemove != null) {
                    TextButton(onClick = onRemove, enabled = !saving) {
                        Text(tr("Remove project"), color = p.danger)
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = !saving && (project != null || name.trim().isNotEmpty()),
                onClick = {
                    scope.launch {
                        saving = true; error = null
                        try {
                            onSave(
                                name.trim(),
                                cwd.trim(),
                                instructions,
                                if (icon == "star" || icon == "code") icon else null,
                                if (color == "green" || color == "amber") color else null,
                            )
                        } catch (e: Exception) {
                            error = e.message ?: tr("Failed.")
                        } finally {
                            saving = false
                        }
                    }
                },
            ) { Text(tr("Save")) }
        },
        dismissButton = { TextButton(onClick = onDismiss, enabled = !saving) { Text(tr("Cancel")) } },
    )

    if (pickingFolder) {
        FolderSearchDialog(
            title = tr("Default working folder"),
            folders = folders,
            current = cwd.takeIf { it.isNotBlank() },
            noneLabel = tr("No default folder"),
            noneValue = null,
            onPick = { picked -> cwd = picked.orEmpty(); pickingFolder = false },
            onDismiss = { pickingFolder = false },
        )
    }
}

private fun LazyListScope.head(key: String, text: String, n: Int) = item(key = "head-$key") {
    Text("$text · $n", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Medium, color = LocalPalette.current.inkMuted,
        modifier = Modifier.semantics { heading() }.padding(start = 16.dp, top = 16.dp, bottom = 4.dp))
}

private fun LazyListScope.chatRows(list: List<TaskItem>, person: String, onOpen: (TaskItem) -> Unit) = items(list, key = { it.id }) { t ->
    TaskRow(t, ViewRule.viewOf(t), unread = Unread.isUnread(t, person), onClick = { onOpen(t) })
    HorizontalDivider(color = LocalPalette.current.line, modifier = Modifier.padding(start = 16.dp))
}

/** A read-only field of the project: its label, then the value on a quiet surface. */
@Composable
private fun Field(label: String, value: String, mono: Boolean) {
    val p = LocalPalette.current
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(top = 12.dp)) {
        Text(label, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Medium, color = p.inkMuted, modifier = Modifier.padding(bottom = 4.dp))
        Text(
            value,
            style = if (mono) MaterialTheme.typography.bodySmall.copy(fontFamily = androidx.compose.ui.text.font.FontFamily.Monospace) else MaterialTheme.typography.bodyMedium,
            color = p.ink, maxLines = if (mono) 2 else 8, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.fillMaxWidth().background(p.surface, RoundedCornerShape(12.dp)).padding(12.dp),
        )
    }
}
