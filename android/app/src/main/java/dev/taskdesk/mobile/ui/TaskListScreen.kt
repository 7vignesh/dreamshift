package dev.taskdesk.mobile.ui

import dev.taskdesk.mobile.plural
import dev.taskdesk.mobile.tr
import android.text.format.DateUtils
import androidx.compose.foundation.layout.offset
import kotlinx.coroutines.delay
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.withFrameNanos
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.StartOffset
import androidx.compose.foundation.background
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.sp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.TextButton
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.foundation.layout.imePadding
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.taskdesk.mobile.Pins
import dev.taskdesk.mobile.Unread
import dev.taskdesk.mobile.Priority
import dev.taskdesk.mobile.RowStatus
import dev.taskdesk.mobile.Segment
import dev.taskdesk.mobile.TeamRule
import dev.taskdesk.mobile.View
import dev.taskdesk.mobile.ViewRule
import dev.taskdesk.mobile.Viewer
import dev.taskdesk.mobile.Who
import dev.taskdesk.mobile.api.BotStats
import dev.taskdesk.mobile.api.TaskItem

/** What a segment lists, newest on top; Active has Needs you first, then Working (the iPhone's order). Priority tasks
 *  are pinned above the rest, in the same order among themselves (Priority.first). `smartOrder` (Sort by urgency):
 *  Needs you in the server's rank order first (web App.tsx `rankFirst`). `botsOn` (Show Bots and the server's flag): an
 *  idle Bot lives in the Bots section; off, it lists in Flows like any task (web view.ts botAway). */
fun listFor(
    tasks: List<TaskItem>, segment: Segment, now: Double = System.currentTimeMillis().toDouble(), workingChip: Boolean = false,
    smartOrder: Boolean = false, botsOn: Boolean = true, viewer: Viewer = Viewer.SINGLE,
): List<Pair<View, TaskItem>> =
    tasks.map { TeamRule.viewFor(it, viewer, now) to it }
        // A Bot idle between wake-ups shows only in the Bots section (docs/bots.md), not in Flows.
        .filter { (v, t) -> Segment.of(v, workingChip) == segment && !ViewRule.botAway(t, now, botsOn) }
        .sortedWith(compareBy<Pair<View, TaskItem>> { if (it.first == View.INPUT) 0 else 1 }
            .thenByDescending { if (segment == Segment.ARCHIVE) it.second.archivedTime else it.second.listTime })
        .let { rows ->
            if (!smartOrder) rows
            else rows.partition { it.first == View.INPUT }.let { (input, rest) -> dev.taskdesk.mobile.PersonalPrefs.rankFirst(input) { it.second.rank } + rest }
        }
        .let { Priority.first(it, { p -> p.second }, now) }

/** One part of Active under its head: "Needs you · n" or "Working · n" (the iPhone's nowRows). */
data class ListSection(val head: String?, val rows: List<Pair<View, TaskItem>>)

/**
 * Active: what needs me on top, what works below it, each under a small head. With nothing working it is the plain
 * Needs you list without a head; every other segment is one list without a head. Pure, tested.
 */
fun sectionsOf(rows: List<Pair<View, TaskItem>>, segment: Segment): List<ListSection> {
    if (segment != Segment.ACTIVE) return listOf(ListSection(null, rows))
    val needs = rows.filter { it.first != View.WORKING }
    val working = rows.filter { it.first == View.WORKING }
    if (working.isEmpty()) return listOf(ListSection(null, needs))
    // i18n-ignore: English heads (tested); sectionHead translates them where they show
    return listOf(ListSection("Needs you · ${needs.size}", needs), ListSection("Working · ${working.size}", working))
}

/**
 * The sections with my Pinned group on top (web/pins.ts, Pins.kt): every task I pinned, whatever its list, then the
 * segment's other rows as sectionsOf sorts them ("Tasks · n" where they had no head). Archive shows as it is. Pure, tested.
 */
fun sectionsWithPins(rows: List<Pair<View, TaskItem>>, all: List<TaskItem>, segment: Segment, who: String): List<ListSection> {
    // Handovers offered to me (web/takeover.ts withOffers): their own group on top of every list but Archive, above the pins.
    val offers = if (segment == Segment.ARCHIVE) emptyList() else all.filter { dev.taskdesk.mobile.Cards.offeredToMe(it.ownerOffer, it.status, who.ifEmpty { null }) }
    if (offers.isNotEmpty()) {
        val ids = offers.map { it.id }.toSet()
        val rest = sectionsWithPins(rows.filter { it.second.id !in ids }, all.filter { it.id !in ids }, segment, who)
            .filter { it.head != null || it.rows.isNotEmpty() }
            .map { if (it.head == null) it.copy(head = "Chats · ${it.rows.size}") else it }
        // i18n-ignore: English heads (tested); sectionHead translates them where they show
        return listOf(ListSection("$OFFER_HEAD · ${offers.size}", offers.map { ViewRule.viewOf(it) to it })) + rest
    }
    val pins = if (segment == Segment.ARCHIVE) emptyList() else Pins.group(all, who)
    if (pins.isEmpty()) return sectionsOf(rows, segment)
    val ids = pins.map { it.id }.toSet()
    val rest = sectionsOf(rows.filter { it.second.id !in ids }, segment)
        .filter { it.head != null || it.rows.isNotEmpty() }
        .map { if (it.head == null) it.copy(head = "Chats · ${it.rows.size}") else it }
    // i18n-ignore: English heads (tested); sectionHead translates them where they show
    return listOf(ListSection("Pinned · ${pins.size}", pins.map { ViewRule.viewOf(it) to it })) + rest
}

/** The head of the handovers offered to me (English, translated by sectionHead). */
const val OFFER_HEAD = "Waiting for you to take over"

/** What a row's swipes and long-press menu do (the iPhone's swipe actions): the trailing one, the leading one. Pure, tested. */
data class RowActions(val trailing: Pair<String, String>?, val leading: Pair<String, String>?)

fun rowActionsOf(t: TaskItem, now: Double = System.currentTimeMillis().toDouble()): RowActions = RowActions(
    trailing = if (t.status == "archived") "unarchive" to "Unarchive" else "archive" to (if (t.isStandingBot) "Back to Bots" else if (t.hasWorkflow) "To Scheduled" else "Archive"),
    leading = when {
        (t.remindAt ?: 0.0) > now -> "unremind" to "Unremind"
        t.status != "archived" -> "remind" to "Remind 1h"
        else -> null
    },
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TaskListScreen(
    tasks: List<TaskItem>,
    loaded: Boolean,
    error: String?,
    segment: Segment,
    onSegment: (Segment) -> Unit,
    onOpen: (String) -> Unit,
    onNew: () -> Unit,
    workingChip: Boolean = false,
    offline: Boolean = false,
    bots: List<BotStats> = emptyList(),
    viewer: Viewer = Viewer.SINGLE,
    who: Who = Who.MINE,
    onWho: (Who) -> Unit = {},
    /** The Mine / Everyone switch shows (a shared server, Only my tasks off; PersonalPrefs.whoShown). */
    whoShown: Boolean = viewer.shared,
    /** Sort by urgency (the person's `smartOrder`): Needs you by the server's rank. */
    smartOrder: Boolean = false,
    /** Bots for the person (Show Bots and the server's flag): off, no Bots section and idle Bots list in Flows. */
    botsOn: Boolean = true,
    /** Rows a swipe just took out (Store.hidden). */
    hidden: Set<String> = emptySet(),
    /** The first read since the app came to the front is not through yet: the list's status (ListStatus) says it once
     *  it takes a while. */
    updating: Boolean = false,
    /** When the list on screen was last current (Store.listAt; null: no list yet): an old one says its time. */
    listAt: Long? = null,
    /** Who the list comes from, for the old list's line ("Connecting to {host}…"): the iPhone's Host.name. */
    host: String = "Dreamshift", // i18n-ignore: product name
    refreshing: Boolean = false,
    onRefresh: () -> Unit = {},
    /** A row's swipe or menu: (task, "archive" | "unarchive" | "remind" | "unremind"); null: no swipes. */
    onRowAction: ((TaskItem, String) -> Unit)? = null,
    /** Shared server: the people (GET /api/people), for the owner of a teammate's task on its row. */
    people: Map<String, dev.taskdesk.mobile.api.PersonItem> = emptyMap(),
    /** Pin or unpin a task for me (a row's long press; anyone who can read it may). */
    onPin: ((TaskItem, Boolean) -> Unit)? = null,
    /** Mark a task read or unread for me (a row's long press). */
    onSeen: ((TaskItem, Boolean) -> Unit)? = null,
    /** Priority on for some minutes (null: until turned off) or off (a row's long press, Store.setPriority). */
    onPriority: ((TaskItem, Boolean, Int?) -> Unit)? = null,
    /** The archive comes in pages (Store.loadArchive): more wait, and how to load the next one. */
    archiveMore: Boolean = false,
    archiveLoading: Boolean = false,
    archiveTotal: Int? = null,
    archiveMine: Int? = null,
    onArchiveMore: () -> Unit = {},
    /** Server-side archive search (GET /api/tasks/archive?q=). */
    archiveSearchResults: List<TaskItem> = emptyList(),
    archiveSearchMore: Boolean = false,
    archiveSearchLoading: Boolean = false,
    archiveSearchQuery: String = "",
    archiveSearchFailed: Boolean = false,
    onArchiveSearch: (String, Boolean) -> Unit = { _, _ -> },
    /** Rename a chat from its row menu. */
    onRename: ((TaskItem, String) -> Unit)? = null,
    /** Move a chat to a project (or null for no project) from its row menu. */
    onMoveProject: ((TaskItem, String?) -> Unit)? = null,
    /** Remind a chat at a chosen preset time from its row menu. */
    onRemindAt: ((TaskItem, Long) -> Unit)? = null,
    /** "Share to…" (SharePickerScreen.kt): the list picks where a share goes. A row or a Bot is the pick (`onOpen`),
     *  New task sits on top, a search filters the rows; no swipes, no menus. */
    pick: ListPick? = null,
    /** Server health warning notice (GET /api/system, web/App.tsx SystemLine); null when healthy or hidden until tomorrow. */
    systemNotice: dev.taskdesk.mobile.api.SystemStatus? = null,
    fixingSystem: Boolean = false,
    onFixSystem: (() -> Unit)? = null,
    onHideSystem: (() -> Unit)? = null,
    /** Admins: the Dreamshift network notice (ServerInfo.meshNotice, the web's banner); null: none or closed. */
    meshNotice: dev.taskdesk.mobile.ServerInfo.MeshNotice? = null,
    onCloseMesh: () -> Unit = {},
    /** Two saved servers or more: the current one's name under the title, a tap lists them to switch (or add one). */
    servers: ServerChoice? = null,
    /** The person's projects (Projects.kt): while they sort by projects, the rows go under a heading per project. */
    projects: dev.taskdesk.mobile.ProjectsInfo? = null,
    /** Folded project headings (this device) and a tap on one. */
    foldedProjects: Set<String> = emptySet(),
    onFoldProject: (String) -> Unit = {},
    /** A project heading's menu: its page, New task in it, edit and remove. */
    onOpenProject: ((String) -> Unit)? = null,
    onNewInProject: ((String) -> Unit)? = null,
    onCreateProject: (suspend (name: String, cwd: String, instructions: String, icon: String?, color: String?) -> String?)? = null,
    onEditProject: (suspend (id: String, cwd: String, instructions: String, icon: String?, color: String?) -> Unit)? = null,
    onRemoveProject: (suspend (id: String) -> Unit)? = null,
    folders: List<dev.taskdesk.mobile.api.Folder> = emptyList(),
    /** The filter menu's Sort into: one list ("list") or by projects ("folders"), the person's own setting. */
    onSort: (String) -> Unit = {},
    /** The server browser's live view (the globe in the top bar); null: this server has none for me. */
    onBrowser: (() -> Unit)? = null,
    /** Settings › App › Sidebar: whether the Later and Scheduled tiles show under Chats on this device. */
    showLater: Boolean = true,
    showScheduled: Boolean = true,
    /** Scheduled view: start a new chat with Repeat enabled. */
    onNewScheduled: (() -> Unit)? = null,
    /** Scheduled view: run-job / pause-job / resume-job / schedule-time / unschedule on a task. */
    onScheduleAction: ((String, String, Map<String, Any?>) -> Unit)? = null,
) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    var editSchedule by remember { mutableStateOf<Triple<String, String, String>?>(null) }
    var deleteSchedule by remember { mutableStateOf<Pair<String, String>?>(null) }
    fun scheduledRunNow(taskId: String, jobId: String) {
        onScheduleAction?.invoke(taskId, "run-job", mapOf("jobId" to jobId))
    }
    fun scheduledPause(taskId: String, jobId: String, paused: Boolean) {
        onScheduleAction?.invoke(taskId, if (paused) "resume-job" else "pause-job", mapOf("jobId" to jobId))
    }
    // Chats: Active (with the working chip, Needs you · Working as two segments); Later, Scheduled and Archived open
    // from the tiles under the list as pages of their own (`sub`), with a way back.
    val segments = if (workingChip) listOf(Segment.ACTIVE, Segment.WORKING) else emptyList()
    val sub = segment in SUB_VIEWS
    // Screenshots (`--ez demoSyncing true`): the Chats list opens with its search field, where the sync mark shows.
    var searching by remember(segment) { mutableStateOf(false) }
    var query by remember(segment) { mutableStateOf("") }
    var renamingTask by remember { mutableStateOf<TaskItem?>(null) }
    var renameText by remember { mutableStateOf("") }
    var movingTask by remember { mutableStateOf<TaskItem?>(null) }
    var remindingTask by remember { mutableStateOf<TaskItem?>(null) }
    var creatingProject by rememberSaveable { mutableStateOf(false) }
    // The project being edited, by id: an id survives a recreation, the project itself comes from the list again.
    var editingProjectId by rememberSaveable { mutableStateOf<String?>(null) }
    val editingProject = editingProjectId?.let { id -> projects?.projects?.firstOrNull { it.id == id } }
    var removingProject by remember { mutableStateOf<dev.taskdesk.mobile.Project?>(null) }

    val closeSearch = { searching = false; query = "" }
    if (sub) androidx.activity.compose.BackHandler { closeSearch(); onSegment(Segment.ACTIVE) }
    else if (searching && pick == null) androidx.activity.compose.BackHandler { closeSearch() }
    // Chat rows keep their existing order and are filtered by the shared search terms.
    val terms = dev.taskdesk.mobile.SearchMatch.terms(query)
    val pr = dev.taskdesk.mobile.SearchMatch.prQuery(query)
    LaunchedEffect(segment, query) {
        if (segment == Segment.ARCHIVE && pick == null) {
            val q = query.trim()
            if (terms.isEmpty()) {
                onArchiveSearch("", true)
            } else {
                delay(250)
                onArchiveSearch(q, true)
            }
        }
    }
    // Chats keeps its own scroll place while a tile page is open, so the way back lands where the person left it (at
    // the tiles); each tile page starts at its top (the iPhone's `backToTiles`).
    val chatsScroll = androidx.compose.runtime.saveable.rememberSaveable(saver = androidx.compose.foundation.lazy.LazyListState.Saver) {
        androidx.compose.foundation.lazy.LazyListState()
    }
    val subScroll = remember(segment) { androidx.compose.foundation.lazy.LazyListState() }
    // Shared server: Mine or Everyone (web/team.ts filterTasks); a teammate's tasks show only under Everyone.
    val shown = TeamRule.filter(tasks, who, viewer)
    val everyone = viewer.shared && who == Who.ALL
    val archiveSearching = pick == null && segment == Segment.ARCHIVE && terms.isNotEmpty()
    // The list's status while it updates (ListStatus, web/liststatus.cases.json): `SYNC` is the small mark in the top
    // bar, the others the line under it. The shadow rows (no list yet) say it already.
    var slowUpdate by remember { mutableStateOf(false) }
    LaunchedEffect(updating) {
        if (!updating) { slowUpdate = false; return@LaunchedEffect }
        // The sync mark only when it takes a while: a quick update shows nothing.
        delay(dev.taskdesk.mobile.ListStatus.SYNC_AFTER_MS.toLong())
        slowUpdate = true
    }
    val listShow = dev.taskdesk.mobile.ListStatus.demo ?: if (!loaded && tasks.isEmpty()) dev.taskdesk.mobile.ListStatus.Show.NONE
    else dev.taskdesk.mobile.ListStatus.show(
        updating = updating,
        updatingForMs = if (slowUpdate) dev.taskdesk.mobile.ListStatus.SYNC_AFTER_MS else 0.0,
        listAgeMs = listAt?.let { (System.currentTimeMillis() - it).toDouble() },
        offline = offline,
        error = error != null,
    )
    Scaffold(
        containerColor = p.bg,
        floatingActionButton = {
            if (pick == null && !sub) androidx.compose.material3.ExtendedFloatingActionButton(onClick = onNew, containerColor = p.ink, contentColor = p.onInk,
                icon = { Icon(Icons.Filled.Add, null) }, text = { Text(tr("New chat"), fontWeight = FontWeight.SemiBold) })
        },
        topBar = {
            if (pick != null) TopAppBar(
                title = { Text(tr("Share to…"), fontWeight = FontWeight.SemiBold) },
                navigationIcon = {
                    if (sub) IconButton(onClick = { onSegment(Segment.ACTIVE) }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("Back")) }
                    else IconButton(onClick = pick.onCancel) { Icon(Icons.Filled.Close, tr("Cancel")) }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = p.bg),
            ) else if (sub) TopAppBar(
                title = { Text(subTitle(segment), fontWeight = FontWeight.SemiBold) },
                navigationIcon = { IconButton(onClick = { closeSearch(); onSegment(Segment.ACTIVE) }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("Back")) } },
                actions = {
                    IconButton(onClick = { if (searching) closeSearch() else searching = true }) {
                        Icon(if (searching) Icons.Filled.Close else Icons.Filled.Search, tr("Search chats"), tint = if (searching) p.info else p.inkMuted)
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = p.bg),
            ) else TopAppBar(
                title = { if (servers != null) ServerSwitcher(servers) else Text(tr("Chats"), fontWeight = FontWeight.SemiBold) },
                actions = {
                    // A slow update while the search field is closed (Android opens it with this button; the iPhone's is
                    // always there): the mark first in the bar. The small title leaves room for it here.
                    if (!searching && listShow == dev.taskdesk.mobile.ListStatus.Show.SYNC) SyncMark()
                    IconButton(onClick = { if (searching) closeSearch() else searching = true }) {
                        Icon(if (searching) Icons.Filled.Close else Icons.Filled.Search, tr("Search chats"), tint = if (searching) p.info else p.inkMuted)
                    }
                    ListFilterMenu(
                        who = who,
                        onWho = onWho,
                        whoShown = whoShown,
                        projects = projects,
                        onSort = onSort,
                        onNewProject = if (!offline && onCreateProject != null) ({ creatingProject = true }) else null,
                    )
                    if (onBrowser != null) IconButton(onClick = onBrowser) { Icon(Glyphs.Globe, tr("Server browser"), tint = p.inkMuted) }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = p.bg),
            )
        },
    ) { pad ->
        Column(Modifier.padding(pad).fillMaxSize().then(if (pick != null) Modifier.imePadding() else Modifier)) {
            // "Share to…": what was shared, New task right on top, then the search; the list's own views below.
            if (pick != null) {
                pick.header()
                if (query.isBlank()) {
                    Row(
                        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onNew).padding(horizontal = 16.dp, vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.Filled.Add, null, tint = p.ink)
                        Spacer(Modifier.width(12.dp))
                        Text(tr("New chat"), fontWeight = FontWeight.SemiBold, color = p.ink)
                    }
                    HorizontalDivider(color = p.line)
                }
                SearchField(query, { query = it }, tr("Search chats"), Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
            } else if (searching) {
                // A slow update of the list: a small mark at the search field's end while it is empty (ListStatus
                // `SYNC`), like the iPhone; not in the top bar, where it squeezed the title.
                SearchField(query, { query = it }, tr("Search chats"), Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                    syncing = !sub && listShow == dev.taskdesk.mobile.ListStatus.Show.SYNC)
            }
            val labels = segments.map { s ->
                val count = if (s == Segment.ACTIVE) shown.count { TeamRule.viewFor(it, viewer) == View.INPUT } else 0
                val label = Segment.label(s, workingChip)
                if (count > 0) "$label $count" else label
            }
            if (!sub && segments.isNotEmpty()) SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
                segments.forEachIndexed { i, s ->
                    SegmentedButton(
                        selected = segment == s,
                        onClick = { onSegment(s) },
                        shape = SegmentedButtonDefaults.itemShape(i, segments.size),
                        icon = {},
                    ) {
                        Text(labels[i], maxLines = 1, softWrap = false, style = MaterialTheme.typography.labelMedium)
                    }
                }
            }
            // The list itself has the switch in its filter menu (top right); "Share to…" keeps it here.
            if (whoShown && pick != null) SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(bottom = 4.dp)) {
                Who.entries.forEachIndexed { i, w ->
                    SegmentedButton(selected = who == w, onClick = { onWho(w) }, shape = SegmentedButtonDefaults.itemShape(i, Who.entries.size), icon = {}) {
                        Text(w.label, maxLines = 1, style = MaterialTheme.typography.labelMedium)
                    }
                }
            }
            if (pick == null && systemNotice != null) {
                val fixTask = tasks.firstOrNull { it.systemFix == true && it.status != "archived" }
                SystemNoticeBanner(
                    sys = systemNotice,
                    fixTask = fixTask,
                    fixing = fixingSystem,
                    onFix = if (fixTask != null) ({ onOpen(fixTask.id) }) else onFixSystem,
                    onHide = if (systemNotice.canHide) onHideSystem else null,
                )
            }
            if (pick == null && meshNotice != null) MeshNoticeBanner(meshNotice, onCloseMesh)
            // The list's status (ListStatus): an old list's time during a slow update, else offline or the last error.
            when {
                listShow == dev.taskdesk.mobile.ListStatus.Show.STALE ->
                    StaleLine(host, dev.taskdesk.mobile.ListStatus.demoListAt ?: listAt ?: System.currentTimeMillis())
                listShow == dev.taskdesk.mobile.ListStatus.Show.OFFLINE || dev.taskdesk.mobile.RestartNotice.demo -> OfflineLine()
                listShow == dev.taskdesk.mobile.ListStatus.Show.ERROR && error != null ->
                    Text(error, color = p.danger, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
            }
            // The title the row shows is searched too (a Bot's name, #6395), so a title copied from the row finds its chat;
            // and a pull request the chat names ("#123", "repo#123", its link; web/prs.ts), like the web's sidebar search.
            val found = { t: TaskItem -> dev.taskdesk.mobile.SearchMatch.chatHit(listOf(t.title, dev.taskdesk.mobile.RowStatus.title(t), t.cwd), t.prs, terms, pr) }
            val rows = listFor(shown, segment, workingChip = workingChip, smartOrder = smartOrder, botsOn = botsOn, viewer = viewer).filter { it.second.id !in hidden && found(it.second) }
            val pinWho = viewer.person ?: ""
            val sections = sectionsWithPins(rows, tasks.filter { it.id !in hidden && found(it) }, segment, pinWho)
            // Sorted by projects (web/projects.ts): Pinned stays on top, the other rows go under their project's heading.
            val byProject = pick == null && dev.taskdesk.mobile.Projects.showsProjects(projects)
            // Handovers offered to me and Pinned stay on top; the other rows go under their projects.
            val top = if (byProject) sections.filter { it.head?.startsWith(OFFER_HEAD) == true || it.head?.startsWith("Pinned") == true } else emptyList()
            val projectRows = if (byProject) sections.filter { s -> top.none { it === s } }.flatMap { it.rows } else emptyList()
            val projectSections = if (byProject) dev.taskdesk.mobile.Projects.projectSections(projectRows.map { it.second }, projects, foldedProjects,
                showEmpty = segment == Segment.ACTIVE && terms.isEmpty()) else emptyList()
            val projectRowOf = projectRows.associateBy { it.second.id }
            // Only "Share to…" lists the Bots here (a Bot takes the share); the Chats list has them in the Bots tab.
            val botRows = if (pick != null && segment == Segment.ACTIVE && botsOn) bots.filter { dev.taskdesk.mobile.SearchMatch.matchesTerms(listOf(it.bot.name.ifBlank { it.title }), terms) } else emptyList()
            val botFolds = rememberBotFolds()
            PullToRefreshBox(isRefreshing = refreshing, onRefresh = onRefresh, modifier = Modifier.fillMaxSize()) {
                LazyColumn(Modifier.fillMaxSize(), state = if (sub) subScroll else chatsScroll) {
                    fun androidx.compose.foundation.lazy.LazyListScope.rowItems(list: List<Pair<View, TaskItem>>) = items(list, key = { it.second.id }) { (v, t) ->
                        // Archive and remind are the owner's: a teammate's task has no swipes and no menu.
                        val own = pick == null && onRowAction != null && TeamRule.isMine(t, viewer) && !offline
                        val pin = if (pick != null || offline || t.status == "archived") null else onPin
                        val unread = Unread.isUnread(t, pinWho)
                        val seen = if (pick != null || offline || t.status == "archived") null else onSeen
                        val canMove = pick == null && !offline && onMoveProject != null && projects?.projects?.isNotEmpty() == true
                        SwipeRow(
                            t,
                            if (own) onRowAction else null,
                            Pins.isPinned(t, pinWho),
                            pin,
                            unread,
                            seen,
                            onRename = if (own && onRename != null) ({ renameText = t.title; renamingTask = t }) else null,
                            onMoveProject = if (canMove) ({ movingTask = t }) else null,
                            onLater = if (own && onRemindAt != null && (t.remindAt ?: 0.0) <= System.currentTimeMillis() && t.status != "archived") ({ remindingTask = t }) else null,
                            priority = if (onPriority != null && !t.isBot && t.status != "archived") ({ on, minutes -> onPriority(t, on, minutes) }) else null,
                        ) { menu ->
                            val offerFrom = if (dev.taskdesk.mobile.Cards.offeredToMe(t.ownerOffer, t.status, viewer.person)) (t.ownerOffer?.from?.let { people[it]?.name ?: it } ?: "") else null
                            TaskRow(t, v, unread = unread, owner = if (offerFrom != null) null else dev.taskdesk.mobile.PeopleRules.rowOwner(t, viewer, people, everyone), offerFrom = offerFrom, query = query, onClick = { onOpen(t.id) }, onLongClick = menu)
                        }
                        HorizontalDivider(color = p.line, modifier = Modifier.padding(start = 16.dp))
                    }
                    if (archiveSearching) {
                        val searchRows = TeamRule.filter(archiveSearchResults, who, viewer).filter { it.id !in hidden }.map { View.ARCHIVED to it }
                        val qTrim = query.trim()
                        val searchPending = archiveSearchLoading || (archiveSearchQuery != qTrim && !archiveSearchFailed && !offline)
                        if (searchPending && (searchRows.isEmpty() || archiveSearchQuery != qTrim)) {
                            items(4, key = { "arch-search-skel-$it" }) { i ->
                                TaskRowSkeleton(i)
                                HorizontalDivider(color = p.line, modifier = Modifier.padding(start = 16.dp))
                            }
                        } else if (searchRows.isEmpty()) {
                            item(key = "arch-search-empty") {
                                SearchEmpty(query, tr("chats"), { query = "" })
                            }
                        } else {
                            rowItems(searchRows)
                            if (archiveSearchMore) item(key = "arch-search-more-${archiveSearchResults.size}") {
                                LaunchedEffect(archiveSearchResults.size, query) { onArchiveSearch(qTrim, false) }
                                SkeletonRows(2)
                            }
                        }
                    } else {
                    // First load (no list from Dreamshift yet): shadow rows in the shape of task rows.
                    if (!loaded && rows.isEmpty()) items(6, key = { "skeleton-$it" }) { i ->
                        TaskRowSkeleton(i)
                        HorizontalDivider(color = p.line, modifier = Modifier.padding(start = 16.dp))
                    }
                    if (segment == Segment.FLOWS && pick == null && onNewScheduled != null) item(key = "new-scheduled") {
                        androidx.compose.material3.OutlinedButton(
                            onClick = onNewScheduled,
                            enabled = !offline,
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                        ) {
                            Icon(Icons.Filled.Add, null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(8.dp))
                            Text(tr("New scheduled chat"))
                        }
                    }
                    // The Archive's first page still loads: its loading rows show below, not "Nothing archived."
                    val archiveWaits = segment == Segment.ARCHIVE && archiveMore && terms.isEmpty()
                    if (loaded && !archiveWaits && sections.all { it.rows.isEmpty() } && botRows.isEmpty()) item(key = "empty") {
                        if (terms.isNotEmpty()) SearchEmpty(query, tr("chats"), { query = "" })
                        else Box(Modifier.fillMaxWidth().padding(vertical = 64.dp), contentAlignment = Alignment.Center) {
                            Text(
                                when (segment) {
                                    Segment.ACTIVE -> if (everyone) tr("Nothing waits for anyone.") else tr("Nothing needs you.")
                                    Segment.WORKING -> tr("No agent at work.")
                                    Segment.LATER -> tr("No reminders.")
                                    Segment.ARCHIVE -> tr("Nothing archived.")
                                    Segment.FLOWS -> tr("No scheduled chats.")
                                },
                                color = p.inkFaint,
                            )
                        }
                    }
                    if (segment == Segment.FLOWS && pick == null) {
                        val flowTasks = sections.flatMap { it.rows }.map { it.second }.distinctBy { it.id }
                        flowTasks.forEach { t ->
                            val own = TeamRule.isMine(t, viewer) && !offline && onScheduleAction != null
                            val jobs = t.workflow?.jobs.orEmpty()
                            if (jobs.isEmpty()) {
                                item(key = "flow-task-${t.id}") {
                                    TaskRow(t, ViewRule.viewOf(t), unread = Unread.isUnread(t, pinWho), onClick = { onOpen(t.id) })
                                    HorizontalDivider(color = p.line, modifier = Modifier.padding(start = 16.dp))
                                }
                            } else {
                                jobs.forEachIndexed { idx, job ->
                                    val jobId = job.id
                                    item(key = "flow-${t.id}-${jobId ?: idx}") {
                                        val title = job.title ?: job.about ?: job.prompt ?: t.title
                                        val isRunning = t.busy || (t.status == "working" && !ViewRule.needsYou(t))
                                        Column(
                                            Modifier.fillMaxWidth().clickable { onOpen(t.id) }.padding(horizontal = 16.dp, vertical = 10.dp),
                                            verticalArrangement = Arrangement.spacedBy(4.dp),
                                        ) {
                                            Text(title, fontWeight = FontWeight.Medium, color = p.ink, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                                if (isRunning) Text(tr("Running"), style = MaterialTheme.typography.labelSmall, color = p.live)
                                                else if (ViewRule.needsYou(t)) Text(tr("Needs you"), style = MaterialTheme.typography.labelSmall, color = p.ink)
                                                else if (job.paused != null) Text(tr("Paused"), style = MaterialTheme.typography.labelSmall, color = p.danger)
                                                Text(dev.taskdesk.mobile.RepeatSchedule.cronWords(job.cron) { k, v -> tr(k, *v) }, style = MaterialTheme.typography.labelSmall, color = p.inkMuted, maxLines = 1)
                                            }
                                            if (t.title != title) Text(t.title, style = MaterialTheme.typography.labelSmall, color = p.inkFaint, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                            if (own && jobId != null) {
                                                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                                    androidx.compose.material3.TextButton(enabled = !isRunning, onClick = { scheduledRunNow(t.id, jobId) }) { Text(tr("Run now")) }
                                                    androidx.compose.material3.TextButton(onClick = { scheduledPause(t.id, jobId, job.paused != null) }) { Text(if (job.paused == null) tr("Pause") else tr("Resume")) }
                                                    androidx.compose.material3.TextButton(onClick = { editSchedule = Triple(t.id, jobId, job.cron) }) { Text(tr("Edit schedule")) }
                                                    androidx.compose.material3.TextButton(onClick = { deleteSchedule = t.id to jobId }) { Text(tr("Delete"), color = p.danger) }
                                                }
                                            }
                                        }
                                        HorizontalDivider(color = p.line, modifier = Modifier.padding(start = 16.dp))
                                    }
                                }
                            }
                        }
                    } else (if (byProject) top else sections).forEach { s ->
                        if (s.head != null) item(key = "head-" + s.head.substringBefore(" ·")) {
                            val offer = s.head.startsWith(OFFER_HEAD)
                            Row(Modifier.semantics(mergeDescendants = true) { heading() }.padding(start = 16.dp, top = 14.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                                if (offer) { Icon(Glyphs.Handover, null, tint = p.info, modifier = Modifier.size(IconSize.inline)); Spacer(Modifier.width(6.dp)) }
                                Text(sectionHead(s.head), style = MaterialTheme.typography.labelMedium, fontWeight = if (offer) FontWeight.SemiBold else FontWeight.Medium, color = if (offer) p.info else p.inkMuted)
                            }
                        }
                        if (s.head?.startsWith("Needs you") == true && s.rows.isEmpty() && loaded && terms.isEmpty()) item(key = "needs-empty") {
                            Text(if (everyone) tr("Nothing waits for anyone.") else tr("Nothing needs you."), color = p.inkFaint, style = MaterialTheme.typography.bodyMedium,
                                modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp), textAlign = androidx.compose.ui.text.style.TextAlign.Center)
                        }
                        rowItems(s.rows)
                    }
                    // Sorted by projects: each project under its heading (chevron, name, count, its menu), then No project.
                    if (segment != Segment.FLOWS || pick != null) projectSections.forEach { ps ->
                        val pid = ps.projectId
                        val proj = pid?.let { id -> projects?.projects?.firstOrNull { it.id == id } }
                        item(key = "project-" + (pid ?: "none")) {
                            if (pid == null) Text(tr(dev.taskdesk.mobile.Projects.NO_PROJECT) + " · " + ps.count, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Medium, color = p.inkMuted,
                                modifier = Modifier.semantics { heading() }.padding(start = 16.dp, top = 14.dp, bottom = 4.dp))
                            else ProjectHead(
                                ps.name.orEmpty(), ps.count, pid in foldedProjects,
                                onFold = { onFoldProject(pid) },
                                onOpen = onOpenProject?.let { { it(pid) } },
                                onNew = onNewInProject?.takeIf { !offline }?.let { { it(pid) } },
                                onEdit = if (!offline && onEditProject != null && proj != null) ({ editingProjectId = proj.id }) else null,
                                onRemove = if (!offline && onRemoveProject != null && proj != null) ({ removingProject = proj }) else null,
                            )
                        }
                        rowItems(ps.ids.mapNotNull { projectRowOf[it] })
                    }
                    // The archive's end while more pages wait: loads the next one when it scrolls into view (the first
                    // when the Archive opens). Its key changes with each page, so the next end loads again.
                    if (segment == Segment.ARCHIVE && (archiveMore || rows.isEmpty())) item(key = "archive-more-${tasks.size}") {
                        LaunchedEffect(tasks.size) { onArchiveMore() }
                        if (archiveMore) Column {
                            repeat(if (rows.isEmpty()) 5 else 2) { i ->
                                TaskRowSkeleton(i)
                                HorizontalDivider(color = p.line, modifier = Modifier.padding(start = 16.dp))
                            }
                        }
                    }
                    botsSection(botRows, botFolds, onOpen)
                    // Under the chats: Later, Scheduled and Archived as one row of tiles (respecting Settings › App › Sidebar).
                    if (!sub && loaded && terms.isEmpty()) item(key = "view-tiles") {
                        val count = { s: Segment -> listFor(shown, s, workingChip = workingChip, botsOn = botsOn, viewer = viewer).count { it.second.id !in hidden } }
                        ViewTiles(
                            listOfNotNull(
                                if (showLater) ViewTile(Segment.LATER, Glyphs.Schedule, count(Segment.LATER)) else null,
                                if (showScheduled) ViewTile(Segment.FLOWS, Glyphs.Event, count(Segment.FLOWS)) else null,
                                ViewTile(Segment.ARCHIVE, Glyphs.Archive,
                                    when {
                                        offline -> null
                                        viewer.shared && !everyone -> archiveMine
                                        else -> archiveTotal
                                    },
                                    loading = !offline && archiveTotal == null && archiveLoading,
                                ),
                            ),
                            onSegment,
                        )
                    }
                    }
                }
            }
        }
    }
    // Rename chat dialog (row.rename)
    renamingTask?.let { t ->
        AlertDialog(
            onDismissRequest = { renamingTask = null },
            title = { Text(tr("Rename chat")) },
            text = {
                androidx.compose.material3.OutlinedTextField(
                    value = renameText,
                    onValueChange = { renameText = it },
                    label = { Text(tr("Title")) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    val next = renameText.trim()
                    renamingTask = null
                    if (next.isNotEmpty() && next != t.title) onRename?.invoke(t, next)
                }) { Text(tr("Rename")) }
            },
            dismissButton = { TextButton(onClick = { renamingTask = null }) { Text(tr("Cancel")) } },
        )
    }

    // Move to project dialog (row.move-project)
    movingTask?.let { t ->
        val list = projects?.projects.orEmpty()
        val cur = projects?.let { dev.taskdesk.mobile.Projects.projectOf(it, t) }
        AlertDialog(
            onDismissRequest = { movingTask = null },
            title = { Text(tr("Move to project")) },
            text = {
                Column {
                    list.forEach { proj ->
                        Row(
                            Modifier.fillMaxWidth().clickable {
                                movingTask = null
                                onMoveProject?.invoke(t, proj.id)
                            }.padding(vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(Glyphs.Folder, null, tint = p.inkMuted, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(10.dp))
                            Text(proj.name, color = p.ink, modifier = Modifier.weight(1f))
                            if (cur == proj.id) Icon(Icons.Filled.Check, null, tint = p.ink, modifier = Modifier.size(18.dp))
                        }
                    }
                    HorizontalDivider(color = p.line)
                    Row(
                        Modifier.fillMaxWidth().clickable {
                            movingTask = null
                            onMoveProject?.invoke(t, null)
                        }.padding(vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(tr("No project"), color = p.inkMuted, modifier = Modifier.weight(1f))
                        if (cur == null) Icon(Icons.Filled.Check, null, tint = p.ink, modifier = Modifier.size(18.dp))
                    }
                }
            },
            confirmButton = {},
            dismissButton = { TextButton(onClick = { movingTask = null }) { Text(tr("Cancel")) } },
        )
    }

    // Later presets dialog from the row menu (row.remind-evening)
    remindingTask?.let { t ->
        val presets = remember(t.id) { dev.taskdesk.mobile.RemindTimes.presets() }
        AlertDialog(
            onDismissRequest = { remindingTask = null },
            title = { Text(tr("Later")) },
            text = {
                Column {
                    presets.forEach { pr ->
                        Row(
                            Modifier.fillMaxWidth().clickable {
                                remindingTask = null
                                onRemindAt?.invoke(t, pr.at)
                            }.padding(vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(pr.label, color = p.ink, modifier = Modifier.weight(1f))
                            Text(dev.taskdesk.mobile.RemindTimes.text(pr.at), style = MaterialTheme.typography.bodySmall, color = p.inkFaint)
                        }
                    }
                }
            },
            confirmButton = {},
            dismissButton = { TextButton(onClick = { remindingTask = null }) { Text(tr("Cancel")) } },
        )
    }

    // Create / edit / remove project dialogs (projects.manage)
    if (creatingProject && onCreateProject != null) {
        ProjectEditDialog(
            project = null,
            folders = folders,
            onDismiss = { creatingProject = false },
            onSave = { name, cwd, instructions, icon, color ->
                onCreateProject(name, cwd, instructions, icon, color)
                creatingProject = false
            },
        )
    }
    editingProject?.let { proj ->
        if (onEditProject != null) {
            ProjectEditDialog(
                project = proj,
                folders = folders,
                onDismiss = { editingProjectId = null },
                onSave = { _, cwd, instructions, icon, color ->
                    onEditProject(proj.id, cwd, instructions, icon, color)
                    editingProjectId = null
                },
                onRemove = if (onRemoveProject != null) ({ editingProjectId = null; removingProject = proj }) else null,
            )
        }
    }
    removingProject?.let { proj ->
        AlertDialog(
            onDismissRequest = { removingProject = null },
            title = { Text(tr("Remove project {name}", "name" to proj.name)) },
            text = { Text(tr("Remove the project (its chats stay)")) },
            confirmButton = {
                TextButton(onClick = {
                    val target = proj
                    removingProject = null
                    scope.launch { runCatching { onRemoveProject?.invoke(target.id) } }
                }) { Text(tr("Remove project"), color = p.danger) }
            },
            dismissButton = { TextButton(onClick = { removingProject = null }) { Text(tr("Cancel")) } },
        )
    }
    editSchedule?.let { (taskId, jobId, currentCron) ->
        RepeatPickerSheet(
            initial = dev.taskdesk.mobile.RepeatSchedule.fromCron(currentCron),
            edit = true,
            onSave = { picked ->
                val cron = picked.changedCron(currentCron)
                if (cron != null) {
                    onScheduleAction?.invoke(taskId, "schedule-time", mapOf("jobId" to jobId, "cron" to cron, "tz" to java.util.TimeZone.getDefault().id))
                }
            },
            onDismiss = { editSchedule = null },
        )
    }
    deleteSchedule?.let { (taskId, jobId) ->
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { deleteSchedule = null },
            title = { Text(tr("Delete schedule?")) },
            text = { Text(tr("The chat stays; it no longer runs on this schedule.")) },
            dismissButton = { androidx.compose.material3.TextButton(onClick = { deleteSchedule = null }) { Text(tr("Cancel")) } },
            confirmButton = {
                androidx.compose.material3.TextButton(onClick = {
                    deleteSchedule = null
                    onScheduleAction?.invoke(taskId, "unschedule", mapOf("jobId" to jobId))
                }) { Text(tr("Delete"), color = p.danger) }
            },
        )
    }
}

/** A project's heading in the task list: a tap folds it (the chevron says which way), the count shows always; the
 *  menu opens the project's page, starts a task in it, edits or removes it. */
@Composable
private fun ProjectHead(
    name: String,
    count: Int,
    folded: Boolean,
    onFold: () -> Unit,
    onOpen: (() -> Unit)?,
    onNew: (() -> Unit)?,
    onEdit: (() -> Unit)? = null,
    onRemove: (() -> Unit)? = null,
) {
    val p = LocalPalette.current
    var menu by remember { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().clickable(onClickLabel = if (folded) tr("Unfold") else tr("Fold"), onClick = onFold).semantics { heading() }
            .padding(start = 12.dp, top = 10.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(if (folded) Icons.AutoMirrored.Filled.KeyboardArrowRight else Icons.Filled.KeyboardArrowDown, null, tint = p.inkMuted, modifier = Modifier.size(IconSize.row))
        Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) {
            Text(name, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, color = p.ink, maxLines = 1, overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false).padding(start = 4.dp))
            Text("$count", style = MaterialTheme.typography.labelMedium, color = p.inkFaint, modifier = Modifier.padding(start = 6.dp))
        }
        if (onNew != null) IconButton(onClick = onNew) { Icon(Icons.Filled.Add, tr("New chat in {project}", "project" to name), tint = p.inkMuted, modifier = Modifier.size(IconSize.row)) }
        if (onOpen != null || onNew != null || onEdit != null || onRemove != null) Box {
            IconButton(onClick = { menu = true }) { Icon(Icons.Filled.MoreVert, tr("More"), tint = p.inkMuted, modifier = Modifier.size(IconSize.row)) }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                if (onOpen != null) DropdownMenuItem(text = { Text(tr("Open project")) }, onClick = { menu = false; onOpen() })
                if (onNew != null) DropdownMenuItem(text = { Text(tr("New chat in {project}", "project" to name)) }, onClick = { menu = false; onNew() })
                if (onEdit != null) DropdownMenuItem(text = { Text(tr("Project settings")) }, onClick = { menu = false; onEdit() })
                if (onRemove != null) DropdownMenuItem(text = { Text(tr("Remove project"), color = p.danger) }, onClick = { menu = false; onRemove() })
            }
        }
    }
}

/** The views that open as pages of their own from the Chats screen's tiles. */
private val SUB_VIEWS = setOf(Segment.LATER, Segment.FLOWS, Segment.ARCHIVE)

/** A sub view's title (and its tile's label). */
private fun subTitle(s: Segment): String = when (s) {
    Segment.LATER -> tr("Later")
    Segment.FLOWS -> tr("Scheduled")
    Segment.ARCHIVE -> tr("Archived")
    else -> tr("Chats")
}

private class ViewTile(val segment: Segment, val icon: androidx.compose.ui.graphics.vector.ImageVector, val count: Int?, val loading: Boolean = false)

/** Later · Scheduled · Archived under the chats: three equal tiles in one rounded card (the Settings cards' look),
 *  each with its icon, label and count (none at 0). */
@Composable
private fun ViewTiles(tiles: List<ViewTile>, onSegment: (Segment) -> Unit) {
    val p = LocalPalette.current
    val shape = RoundedCornerShape(14.dp)
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(top = 20.dp, bottom = 96.dp)
            .height(androidx.compose.foundation.layout.IntrinsicSize.Min)
            .clip(shape).background(p.surface, shape).border(1.dp, p.line, shape),
    ) {
        tiles.forEachIndexed { i, t ->
            if (i > 0) Box(Modifier.width(1.dp).fillMaxHeight().padding(vertical = 12.dp).background(p.line))
            val label = subTitle(t.segment)
            Column(
                Modifier.weight(1f).heightIn(min = 68.dp).clickable(role = Role.Button, onClickLabel = label) { onSegment(t.segment) }
                    .padding(vertical = 10.dp, horizontal = 4.dp)
                    .semantics(mergeDescendants = true) { contentDescription = if ((t.count ?: 0) > 0) "$label, ${t.count}" else label },
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(t.icon, null, tint = p.inkMuted, modifier = Modifier.size(IconSize.row))
                    if (t.loading) Skeleton(Modifier.padding(start = 6.dp), width = 24.dp, height = 12.dp)
                    else (t.count ?: 0).takeIf { it > 0 }?.let { Count(it, modifier = Modifier.padding(start = 6.dp)) }
                }
                Spacer(Modifier.height(4.dp))
                Text(label, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Medium, color = p.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

/** Server health warning banner above the task list (matches web/App.tsx SystemLine and iOS SystemNoticeBanner).
 *  Hides until the next calendar day via `onHide`; "Disk full: cannot save" never hides (`onHide == null`). */
@Composable
private fun SystemNoticeBanner(
    sys: dev.taskdesk.mobile.api.SystemStatus,
    fixTask: TaskItem?,
    fixing: Boolean,
    onFix: (() -> Unit)?,
    onHide: (() -> Unit)?,
) {
    val p = LocalPalette.current
    fun gb(bytes: Double): String {
        val g = bytes / 1_073_741_824.0
        return if (g >= 100) String.format(java.util.Locale.US, "%.0f GB", g) else String.format(java.util.Locale.US, "%.1f GB", g)
    }
    val diskBad = sys.low || !sys.saveError.isNullOrEmpty()
    val title = listOfNotNull(
        if (!sys.saveError.isNullOrEmpty()) tr("Disk full: cannot save") else if (sys.low) tr("Disk almost full") else null,
        if (sys.memLow) tr("Memory almost full") else null,
        if (sys.cpuHigh) tr("CPU busy for a minute") else null,
    ).joinToString(" · ")
    val meta = listOfNotNull(
        if (diskBad) tr("{free} free of {total}", "free" to gb(sys.free), "total" to gb(sys.total)) else null,
        if (sys.memLow) tr("{used} of {total} used", "used" to gb(sys.memUsed), "total" to gb(sys.memTotal)) else null,
        if (sys.cpuHigh) tr("CPU {n}% over the last minute", "n" to kotlin.math.round(sys.cpuAvg).toInt()) else null,
        fixTask?.let { if (it.status == "working") tr("An agent is on it") else tr("An agent waits for you") },
    ).joinToString(" · ")
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(p.dangerSoft)
            .padding(horizontal = 12.dp, vertical = 9.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, color = p.danger, style = MaterialTheme.typography.labelLarge)
            if (meta.isNotEmpty()) Text(meta, color = p.danger.copy(alpha = 0.85f), style = MaterialTheme.typography.bodySmall)
        }
        if (onFix != null) {
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .border(1.dp, p.danger, RoundedCornerShape(6.dp))
                    .clickable(enabled = !fixing, role = Role.Button, onClick = onFix)
                    .padding(horizontal = 9.dp, vertical = 5.dp),
            ) {
                Text(
                    if (fixTask != null) tr("Open") else if (fixing) tr("Starting…") else tr("Fix it"),
                    color = p.danger,
                    style = MaterialTheme.typography.labelMedium,
                )
            }
        }
        if (onHide != null) {
            IconButton(onClick = onHide, modifier = Modifier.size(28.dp)) {
                Icon(Icons.Filled.Close, contentDescription = tr("Hide until tomorrow"), tint = p.danger.copy(alpha = 0.8f), modifier = Modifier.size(16.dp))
            }
        }
    }
}

/** The admins' Dreamshift network notice above the task list (ServerInfo.meshNotice, the web's banner and the iPhone's
 *  MeshNoticeBanner): why the server has no network yet, with the command as a copy line, or once that it switched. */
@Composable
private fun MeshNoticeBanner(note: dev.taskdesk.mobile.ServerInfo.MeshNotice, onClose: () -> Unit) {
    val p = LocalPalette.current
    Row(
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(p.surfaceStrong)
            .padding(horizontal = 12.dp, vertical = 9.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(note.title, color = if (note.command != null) p.warn else p.info, style = MaterialTheme.typography.labelLarge)
            Text(note.text, color = p.inkMuted, style = MaterialTheme.typography.bodySmall)
            note.command?.let { Markdown("`$it`") }
        }
        IconButton(onClick = onClose) {
            Icon(Icons.Filled.Close, contentDescription = if (note.command != null) tr("Not now") else tr("Close"), tint = p.inkMuted, modifier = Modifier.size(16.dp))
        }
    }
}

/** The task list as "Share to…" (SharePickerScreen.kt): what was shared on top, New task (`onNew`), Close. */
class ListPick(val header: @Composable () -> Unit, val onCancel: () -> Unit)

/**
 * A row with the iPhone's swipe actions: swipe left for Archive (To Workflows for a workflow, Unarchive in Archive),
 * swipe right for Remind 1h (Unremind in Later). A long press opens the same actions as a menu. `act` null: a plain row.
 */
@Composable
private fun SwipeRow(
    t: TaskItem,
    act: ((TaskItem, String) -> Unit)?,
    pinned: Boolean = false,
    pin: ((TaskItem, Boolean) -> Unit)? = null,
    unread: Boolean = false,
    seen: ((TaskItem, Boolean) -> Unit)? = null,
    onRename: (() -> Unit)? = null,
    onMoveProject: (() -> Unit)? = null,
    onLater: (() -> Unit)? = null,
    priority: ((Boolean, Int?) -> Unit)? = null,
    content: @Composable (menu: (() -> Unit)?) -> Unit,
) {
    var menu by remember { mutableStateOf(false) }
    // Priority's choices open under it (the web's submenu) until the menu closes.
    var priorityOpen by remember { mutableStateOf(false) }
    LaunchedEffect(menu) { if (!menu) priorityOpen = false }
    val haptic = LocalHapticFeedback.current
    var delete by remember(t.id) { mutableStateOf(false) }
    if (delete && act != null) DeleteChatDialog(t, { delete = false }) { act(t, "delete") }
    val sharedItems: @Composable () -> Unit = {
        if (pin != null) DropdownMenuItem(text = { Text(if (pinned) tr("Unpin") else tr("Pin")) }, onClick = { menu = false; pin(t, !pinned) })
        if (seen != null) DropdownMenuItem(text = { Text(if (unread) tr("Mark as read") else tr("Mark as unread")) }, onClick = { menu = false; seen(t, !unread) })
        if (onMoveProject != null) DropdownMenuItem(text = { Text(tr("Move to project")) }, onClick = { menu = false; onMoveProject() })
        // Priority (the row's amber bolt): on, one item to turn it off; off, the timed choices.
        if (priority != null) {
            val bolt: @Composable () -> Unit = { Icon(Glyphs.Bolt, null, tint = LocalPalette.current.amber, modifier = Modifier.size(IconSize.row)) }
            if (t.isPriority()) DropdownMenuItem(text = { Text(tr("Priority off")) }, leadingIcon = bolt, onClick = { menu = false; priority(false, null) })
            else {
                DropdownMenuItem(text = { Text(tr("Priority")) }, leadingIcon = bolt, onClick = { priorityOpen = !priorityOpen })
                if (priorityOpen) Priority.CHOICES.forEach { c ->
                    DropdownMenuItem(text = { Text(c.label) }, leadingIcon = { Spacer(Modifier.size(IconSize.row)) }, onClick = { menu = false; priority(true, c.minutes.takeIf { it > 0 }) })
                }
            }
        }
    }
    if (act == null) {
        // A teammate's task: no swipes, only Pin / Mark read / Move to project in the long-press menu.
        if (pin == null && seen == null && onMoveProject == null) { content(null); return }
        Box {
            content { dev.taskdesk.mobile.Haptics.longPress(haptic); menu = true }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) { sharedItems() }
        }
        return
    }
    val p = LocalPalette.current
    val actions = rowActionsOf(t)
    val state = rememberSwipeToDismissBoxState(confirmValueChange = { v ->
        val a = when (v) {
            SwipeToDismissBoxValue.EndToStart -> actions.trailing
            SwipeToDismissBoxValue.StartToEnd -> actions.leading
            SwipeToDismissBoxValue.Settled -> null
        }
        if (a != null) act(t, a.first)
        // The row snaps back; the Store takes it out of the list at once (hidden) until Dreamshift's list has the change.
        false
    })
    Box {
        SwipeToDismissBox(
            state = state,
            enableDismissFromStartToEnd = actions.leading != null,
            enableDismissFromEndToStart = actions.trailing != null,
            backgroundContent = {
                val toStart = state.dismissDirection == SwipeToDismissBoxValue.EndToStart
                val a = if (toStart) actions.trailing else actions.leading
                val strong = toStart && a?.first == "archive"
                Box(
                    Modifier.fillMaxSize().background(if (strong) p.ink else p.surfaceStrong).padding(horizontal = 20.dp),
                    contentAlignment = if (toStart) Alignment.CenterEnd else Alignment.CenterStart,
                ) {
                    if (a != null) Text(rowActionLabel(a.second), color = if (strong) p.onInk else p.ink, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.labelLarge)
                }
            },
        ) { Box(Modifier.background(p.bg)) { content { dev.taskdesk.mobile.Haptics.longPress(haptic); menu = true } } }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            sharedItems()
            if (onRename != null) DropdownMenuItem(text = { Text(tr("Rename")) }, onClick = { menu = false; onRename() })
            actions.leading?.let { (name, _) ->
                if (name == "remind" && onLater != null) {
                    DropdownMenuItem(text = { Text(tr("Later")) }, onClick = { menu = false; onLater() })
                } else {
                    DropdownMenuItem(text = { Text(if (name == "remind") tr("Remind in 1 hour") else tr("Unremind")) }, onClick = { menu = false; act(t, name) })
                }
            }
            actions.trailing?.let { (name, label) ->
                DropdownMenuItem(text = { Text(rowActionLabel(label)) }, onClick = { menu = false; act(t, name) })
            }
            DropdownMenuItem(text = { Text(tr("Delete"), color = p.danger) }, onClick = { menu = false; delete = true })
        }
    }
}

/** A loading row: the shape of a task row (dot, title, badge/folder and right time), with the shared shimmer (Loading.kt). */
@Composable
private fun TaskRowSkeleton(index: Int) {
    val widths = listOf(0.72f, 0.55f, 0.84f, 0.62f, 0.78f, 0.5f)
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 14.dp).semantics { contentDescription = tr("Loading chats") }) {
        Skeleton(Modifier.padding(top = 4.dp), width = 8.dp, height = 8.dp, radius = 4.dp)
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) { Skeleton(Modifier.fillMaxWidth(widths[index % widths.size]), height = 14.dp) }
                Spacer(Modifier.width(10.dp))
                Skeleton(width = 34.dp, height = 11.dp)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (index % 3 == 0) Skeleton(width = 54.dp, height = 14.dp, radius = 7.dp)
                Skeleton(width = 70.dp, height = 11.dp)
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun TaskRow(t: TaskItem, v: View, unread: Boolean = false, owner: dev.taskdesk.mobile.api.PersonItem? = null, offerFrom: String? = null, query: String = "", onClick: () -> Unit, onLongClick: (() -> Unit)? = null) {
    val p = LocalPalette.current
    val text = RowStatus.text(t, v)
    val since = if (t.busy) t.turnStartedAt else null
    val title = highlighted(RowStatus.title(t), query, searchHitColor())
    // One line, like the desktop sidebar: the icon, the title, a robot glyph for a Bot, then the run time while it works.
    // The task open beside the list on a wide screen is shaded (WideFrame.kt).
    Row(
        Modifier.fillMaxWidth().background(if (LocalOpenTask.current == t.id) p.bubble else if (offerFrom != null) p.info.copy(alpha = 0.1f) else Color.Transparent)
            .combinedClickable(onClick = onClick, onLongClick = onLongClick, onLongClickLabel = if (onLongClick != null) tr("Actions") else null)
            .padding(horizontal = 16.dp, vertical = 14.dp)
            // i18n-ignore: the title and status are translated already, "Bot" is the same word
            .semantics(mergeDescendants = true) { contentDescription = "${RowStatus.title(t)}, $text${if (t.bot != null) ", Bot" else ""}" },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        // A handover offered to me: the handover mark instead of the status mark (web/takeover.ts offeredToMe).
        // Bots draw their round Dreamshift avatar with on-Bot status in the same slot so titles start at the same point.
        if (offerFrom != null) {
            StatusMark(StatusKind.HANDOVER, size = IconSize.chat)
        } else if (t.bot != null) {
            BotFace(
                face = t.bot.face ?: dev.taskdesk.mobile.BotRules.DEFAULT_FACE,
                state = BotAvatarState.from(RowStatus.mark(RowStatus.input(t, v))),
                size = IconSize.chat,
            )
        } else {
            ChatStatusMark(RowStatus.mark(RowStatus.input(t, v)))
        }
        Spacer(Modifier.width(12.dp))
        owner?.let { OwnerBadge(it); Spacer(Modifier.width(6.dp)) }
        // Priority: an amber bolt before the title, and how long it still lasts when it has an end.
        val priority = t.isPriority()
        if (priority) {
            Icon(Glyphs.Bolt, tr("Priority"), tint = p.amber, modifier = Modifier.size(IconSize.inline))
            Spacer(Modifier.width(4.dp))
        }
        if (offerFrom != null) Column(Modifier.weight(1f)) {
            Text(title, fontWeight = if (unread) FontWeight.ExtraBold else FontWeight.Medium, color = p.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(tr("From {name} · take it over?", "name" to offerFrom), style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold, color = p.info, maxLines = 1, overflow = TextOverflow.Ellipsis)
        } else Text(title, fontWeight = if (unread) FontWeight.ExtraBold else FontWeight.Medium, color = p.ink, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        if (priority) Priority.left(t)?.let { left ->
            Text(left, style = MaterialTheme.typography.labelSmall, color = p.amber, fontWeight = FontWeight.Medium, maxLines = 1)
        }
        if (since != null) {
            Box(Modifier.width(58.dp), contentAlignment = Alignment.CenterEnd) { RunTime(since.toLong()) }
        }
    }
}

/** How long a working task's turn has run (12m 04s), ticking once a second. */
@Composable
private fun RunTime(since: Long) {
    val p = LocalPalette.current
    var now by remember { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(since) { while (true) { delay(1000); now = System.currentTimeMillis() } }
    val s = ((now - since) / 1000).coerceAtLeast(0)
    val text = if (s < 60) "${s}s" else if (s < 3600) "${s / 60}m ${"%02d".format(s % 60)}s" else "${s / 3600}h ${s % 3600 / 60}m"
    Text(text, style = MaterialTheme.typography.labelSmall, color = p.inkFaint, maxLines = 1, softWrap = false)
}

@Composable
internal fun ChatStatusMark(mark: RowStatus.Mark) {
    StatusMark(when (mark) {
        RowStatus.Mark.WORKING -> StatusKind.WORKING
        RowStatus.Mark.QUESTION -> StatusKind.ASKS
        RowStatus.Mark.PASSKEY -> StatusKind.APPROVE
        RowStatus.Mark.ERROR -> StatusKind.FAILED
        RowStatus.Mark.LIMIT -> StatusKind.LIMIT
        RowStatus.Mark.DONE -> StatusKind.DONE
        RowStatus.Mark.LATER -> StatusKind.LATER
        RowStatus.Mark.WORKFLOW -> StatusKind.WORKFLOW
        RowStatus.Mark.ARCHIVED -> StatusKind.ARCHIVED
        RowStatus.Mark.IDLE -> StatusKind.IDLE
    }, size = IconSize.chat)
}

/** A segmented control whose segments are as wide as their labels need (weight by length), for five segments on a phone. */
@Composable
fun FittedSegments(labels: List<String>, selected: Int, onSelect: (Int) -> Unit, modifier: Modifier = Modifier) {
    val outline = MaterialTheme.colorScheme.outline
    val shape = RoundedCornerShape(50)
    Row(modifier.height(40.dp).clip(shape).border(1.dp, outline, shape)) {
        labels.forEachIndexed { i, label ->
            if (i > 0) Box(Modifier.width(1.dp).fillMaxHeight().background(outline))
            val on = i == selected
            Box(
                Modifier.weight(label.length + 2f).fillMaxHeight()
                    .background(if (on) MaterialTheme.colorScheme.secondaryContainer else Color.Transparent)
                    .selectable(selected = on, role = Role.Tab, onClick = { onSelect(i) }),
                contentAlignment = Alignment.Center,
            ) {
                Text(label, maxLines = 1, softWrap = false, style = MaterialTheme.typography.labelMedium,
                    color = if (on) MaterialTheme.colorScheme.onSecondaryContainer else MaterialTheme.colorScheme.onSurface)
            }
        }
    }
}

/** "Just now" under a minute (Android's own text would say "0 minutes ago"), else "5 minutes ago", "Yesterday", … */
internal fun ago(at: Long, now: Long = System.currentTimeMillis()): String {
    if (now - at in 0 until 60_000) return tr("Just now")
    // Android's own words follow the phone's language; in German the app's own (the phone may be in English).
    if (dev.taskdesk.mobile.I18n.lang != dev.taskdesk.mobile.Lang.EN && now >= at) {
        val m = (now - at) / 60_000
        return when {
            m < 60 -> tr("{n} min ago", "n" to m)
            m < 24 * 60 -> tr("{n} h ago", "n" to m / 60)
            else -> plural("1 day ago", "{n} days ago", m / (24 * 60))
        }
    }
    return DateUtils.getRelativeTimeSpanString(at, now, DateUtils.MINUTE_IN_MILLIS).toString()
}

/** Whose task it is, on a shared server: the person's profile picture (else the initial in their color), then the name
 *  (the iPhone's OwnerBadge). */
@Composable
fun OwnerBadge(person: dev.taskdesk.mobile.api.PersonItem, showName: Boolean = true) {
    val p = LocalPalette.current
    val color = person.color?.takeIf { it.length == 7 && it.startsWith("#") }?.let { runCatching { Color(android.graphics.Color.parseColor(it)) }.getOrNull() } ?: p.inkMuted
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier.semantics(mergeDescendants = true) { contentDescription = tr("{name}'s chat", "name" to person.name) }) {
        Box(Modifier.size(16.dp).clip(CircleShape).background(color, CircleShape), contentAlignment = Alignment.Center) {
            val media = dev.taskdesk.mobile.ui.LocalMedia.current
            // A picture that does not load leaves the initial (MediaLoader.avatar, kept per address).
            val pic by androidx.compose.runtime.produceState<androidx.compose.ui.graphics.ImageBitmap?>(null, person.avatar) {
                value = person.avatar?.let { media.avatar(it) }
            }
            val shown = pic
            if (shown != null) androidx.compose.foundation.Image(shown, null, Modifier.size(16.dp), contentScale = androidx.compose.ui.layout.ContentScale.Crop)
            else Text(person.initial, color = Color.White, fontWeight = FontWeight.Bold, fontSize = 10.sp, lineHeight = 10.sp)
        }
        if (showName) Text(person.name, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Medium, color = p.inkMuted, maxLines = 1)
    }
}

/** A section head of sectionsOf / sectionsWithPins ("Needs you · 3", tested in English) in the app's language. */
private fun sectionHead(head: String): String {
    val name = head.substringBefore(" · ")
    return if (name == head) tr(head) else tr(name) + " · " + head.substringAfter(" · ")
}

/** A swipe's word of rowActionsOf (tested in English) in the app's language; "Archive" is the verb there. */
private fun rowActionLabel(label: String): String = if (label == "Archive") tr("Archive##verb") else tr(label)

/** The task list's title with the current server's name under it; a tap lists the saved servers (a check on the
 *  current one, each name with its host under it) and "Add server…" (web/servers.ts serverLabels). */
@Composable
private fun ServerSwitcher(servers: ServerChoice) {
    val p = LocalPalette.current
    var open by remember { mutableStateOf(false) }
    Box {
        Row(
            Modifier.clip(RoundedCornerShape(8.dp)).clickable { open = true }.padding(end = 4.dp)
                .semantics { contentDescription = tr("Server: {name}. Switch server", "name" to (servers.currentLabel ?: "")) },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column {
                Text(tr("Chats"), fontWeight = FontWeight.SemiBold)
                servers.currentLabel?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = p.inkMuted, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis) }
            }
            Icon(androidx.compose.material.icons.Icons.Filled.ArrowDropDown, null, tint = p.inkMuted, modifier = Modifier.size(IconSize.row))
        }
        DropdownMenu(open, onDismissRequest = { open = false }) {
            servers.entries.forEach { e ->
                val here = e.id == servers.current
                DropdownMenuItem(
                    // The name, the host small and grey under it (a server without a name shows only its host).
                    text = {
                        Column {
                            Text(e.name.ifEmpty { e.host }, fontWeight = if (here) FontWeight.SemiBold else null, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                            if (e.name.isNotEmpty()) Text(e.host, style = MaterialTheme.typography.bodySmall, color = p.inkFaint, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                        }
                    },
                    leadingIcon = { if (here) Icon(Icons.Filled.Check, tr("Current")) else Spacer(Modifier.size(24.dp)) },
                    onClick = { open = false; if (!here) servers.onSwitch(e.id) },
                )
            }
            HorizontalDivider(color = p.line)
            DropdownMenuItem(
                text = { Text(tr("Add server…")) },
                leadingIcon = { Icon(Icons.Filled.Add, null) },
                onClick = { open = false; servers.onAdd() },
            )
        }
    }
}

/** The Chats list's filter (top right), the desktop sidebar's menu (web/SideSort.tsx) on the phone: Show (Only mine or
 *  Everyone, on a shared server with Only my tasks off) and Sort into (One list or Projects, while the person has
 *  projects; the same setting as the computer). Tinted while not at the defaults; nothing to pick, no button. */
@Composable
private fun ListFilterMenu(
    who: Who,
    onWho: (Who) -> Unit,
    whoShown: Boolean,
    projects: dev.taskdesk.mobile.ProjectsInfo?,
    onSort: (String) -> Unit,
    onNewProject: (() -> Unit)? = null,
) {
    val p = LocalPalette.current
    val hasProjects = projects?.projects?.isNotEmpty() == true
    if (!whoShown && projects == null) return
    val sort = if (projects?.sort == "folders") "folders" else "list"
    val active = (whoShown && who == Who.ALL) || (hasProjects && sort == "folders")
    var open by remember { mutableStateOf(false) }
    Box {
        IconButton(onClick = { open = true }) { Icon(Glyphs.Filter, tr("Sort and filter chats"), tint = if (active) p.info else p.inkMuted) }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            if (whoShown) {
                FilterHead(tr("Show"))
                FilterItem(tr("Only mine"), who == Who.MINE) { open = false; onWho(Who.MINE) }
                FilterItem(tr("Everyone"), who == Who.ALL) { open = false; onWho(Who.ALL) }
            }
            if (projects != null) {
                if (whoShown) HorizontalDivider()
                FilterHead(tr("Sort into"))
                FilterItem(tr("One list"), sort == "list") { open = false; onSort("list") }
                FilterItem(tr("Projects"), sort == "folders") { open = false; onSort("folders") }
                if (onNewProject != null) {
                    HorizontalDivider()
                    DropdownMenuItem(
                        text = { Text(tr("New project…")) },
                        leadingIcon = { Icon(Icons.Filled.Add, null) },
                        onClick = { open = false; onNewProject() },
                    )
                }
            }
        }
    }
}

/** The same filter button with only its Show part (Only mine or Everyone), for the To-dos page (ui/IssuesScreen.kt):
 *  one menu for chats and to-dos, as on the computer (web/SideSort.tsx ShowWho). Tinted while it shows Everyone. */
@Composable
internal fun ShowWhoMenu(label: String, everyone: Boolean, onMine: () -> Unit, onEveryone: () -> Unit) {
    val p = LocalPalette.current
    var open by remember { mutableStateOf(false) }
    Box {
        IconButton(onClick = { open = true }) { Icon(Glyphs.Filter, label, tint = if (everyone) p.info else p.inkMuted) }
        androidx.compose.material3.DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            FilterHead(tr("Show"))
            FilterItem(tr("Only mine"), !everyone) { open = false; onMine() }
            FilterItem(tr("Everyone"), everyone) { open = false; onEveryone() }
        }
    }
}

@Composable
private fun FilterHead(text: String) {
    Text(text, color = LocalPalette.current.inkFaint, style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp))
}

@Composable
private fun FilterItem(label: String, on: Boolean, pick: () -> Unit) {
    androidx.compose.material3.DropdownMenuItem(
        text = { Text(label, fontWeight = if (on) FontWeight.SemiBold else null) },
        trailingIcon = { if (on) Icon(Icons.Filled.Check, null, tint = LocalPalette.current.ink) },
        onClick = pick,
    )
}

/** The list updates and it takes a while (ListStatus `SYNC`): the update mark, quiet and still, with the shimmer of things
 *  that load, at the end of the list's search field while it is open (SearchField `syncing`), else first in the top bar's
 *  actions. Not a button (the iPhone's SyncMark). */
@Composable
fun SyncMark() {
    val p = LocalPalette.current
    val desc = tr("Updating…")
    Box(Modifier.size(40.dp).semantics { contentDescription = desc }, contentAlignment = Alignment.Center) {
        Icon(Glyphs.Sync, null, tint = p.inkMuted, modifier = Modifier.size(IconSize.row).shimmer())
    }
}

/** The list on screen is old and no new one is in yet (the app just opened, the network is slow): says from when it is,
 *  so the old copy never looks current (the iPhone's StaleNote). */
@Composable
fun StaleLine(host: String, since: Long) {
    val p = LocalPalette.current
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(Glyphs.Sync, null, tint = p.inkMuted, modifier = Modifier.size(IconSize.inline))
        Spacer(Modifier.width(6.dp))
        Text(
            tr("Connecting to {host}… Showing the list from {time}.", "host" to host, "time" to dev.taskdesk.mobile.DateText.stamp(since)),
            color = p.inkMuted, style = MaterialTheme.typography.labelMedium,
        )
    }
}
