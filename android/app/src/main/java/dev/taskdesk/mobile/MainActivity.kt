package dev.taskdesk.mobile

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.SystemBarStyle
import androidx.compose.ui.graphics.toArgb
import androidx.activity.viewModels
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import dev.taskdesk.mobile.ui.collectPicked
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import android.net.Uri
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.ui.graphics.vector.ImageVector
import dev.taskdesk.mobile.ui.readablePage
import androidx.compose.material3.Scaffold
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import dev.taskdesk.mobile.api.Api
import dev.taskdesk.mobile.ui.MediaLoader
import dev.taskdesk.mobile.ui.IconSize
import dev.taskdesk.mobile.ui.LocalMedia
import dev.taskdesk.mobile.ui.ReplyActions
import dev.taskdesk.mobile.ui.SettingsActions
import dev.taskdesk.mobile.ui.SettingsScreen
import dev.taskdesk.mobile.ui.TodoActions
import dev.taskdesk.mobile.ui.TodosScreen
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import dev.taskdesk.mobile.push.Push
import dev.taskdesk.mobile.ui.CardActions
import dev.taskdesk.mobile.ui.ChatScreen
import dev.taskdesk.mobile.ui.LocalPalette
import dev.taskdesk.mobile.ui.NewTaskScreen
import dev.taskdesk.mobile.ui.TaskActions
import dev.taskdesk.mobile.ui.PairScreen
import dev.taskdesk.mobile.setup.Onboarding
import dev.taskdesk.mobile.setup.OnboardingScreen
import dev.taskdesk.mobile.setup.PhoneSetup
import dev.taskdesk.mobile.setup.SetupChecklistButton
import dev.taskdesk.mobile.setup.ServerWizard
import dev.taskdesk.mobile.ui.TaskListScreen
import dev.taskdesk.mobile.ui.DreamshiftTheme
import dev.taskdesk.mobile.vault.SmsConsent

class MainActivity : ComponentActivity() {
    companion object {
        /** The navigation bar scrims of enableEdgeToEdge()'s own default (three-button navigation only). */
        private val LIGHT_SCRIM = android.graphics.Color.argb(0xe6, 0xFF, 0xFF, 0xFF)
        private val DARK_SCRIM = android.graphics.Color.argb(0x80, 0x1b, 0x1b, 0x1b)
        const val EXTRA_TASK = "taskId"
        const val EXTRA_OPEN = "open"
        const val EXTRA_GRANT = "grant"
        const val EXTRA_CLIP = "clip"
        /** The saved server a notification came from (docs/multi-server-push.md): the app switches to it first. */
        const val EXTRA_SID = "sid"
        /** A notification button of a server the app must switch to first (NotificationActions' action name). */
        const val EXTRA_ACTION = "notifyAction"
        /** Optional debug/preview override for the v0.6.0 rebrand reveal ("reveal" | "taskdesk" | "dreamshift"). */
        const val EXTRA_BRAND = "brand"
    }

    private val store: Store by viewModels()
    /** The shortcuts of a hardware keyboard, handled by the screen while it is shown (Wide.kt `Shortcuts`). */
    private var onShortcut: ((Shortcuts.Key) -> Boolean)? = null
    /** The web's main keys (PhoneKeys.kt): the action and, for a card's number, the number. */
    private var onPhoneKey: ((String, Int) -> Boolean)? = null
    /** Settings › Passwords and keys, Connectors, Environments or Your computer, opened from Settings or a request's notification. */
    private val subpage = kotlinx.coroutines.flow.MutableStateFlow<String?>(null)
    /** A page to open in the preview from a link of the server or a share link (`openNet`), taken by the UI below. */
    private val netPreview = kotlinx.coroutines.flow.MutableStateFlow<dev.taskdesk.mobile.api.TaskItem.PreviewRef?>(null)
    private val netHook: (String) -> Boolean = { url -> openNet(url) }
    /** A pairing or invite link opened from outside, waiting for the person's Connect (handle). */
    private val linkOffer = kotlinx.coroutines.flow.MutableStateFlow<String?>(null)
    /** Debug/preview override for the v0.6.0 rebrand reveal (EXTRA_BRAND). */
    private val brandOverride = kotlinx.coroutines.flow.MutableStateFlow<BrandOverride?>(null)
    /** Android's "may Dreamshift read this one SMS?" screen (SMS User Consent). */
    private val smsConsent = registerForActivityResult(androidx.activity.result.contract.ActivityResultContracts.StartActivityForResult()) { r ->
        SmsConsent.result(r.resultCode, r.data)
    }

    /** The system bars and the window behind Compose in the look the app draws. */
    private fun followLook(dark: Boolean) {
        enableEdgeToEdge(
            SystemBarStyle.auto(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT) { dark },
            SystemBarStyle.auto(LIGHT_SCRIM, DARK_SCRIM) { dark },
        )
        window.setBackgroundDrawable(android.graphics.drawable.ColorDrawable(dev.taskdesk.mobile.ui.palette(dark).bg.toArgb()))
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        I18n.init(this) // the app's language before the first frame (I18n.kt)
        followLook(AppTheme.isDarkNow(this)) // the look before the first frame, also when Appearance differs from the system
        LinkOpening.net = netHook
        SmsConsent.attach(smsConsent)
        // Android gives a recreated activity its original launch intent. A tap (especially a reply) is one-shot.
        if (savedInstanceState == null) handle(intent)
        else if (savedInstanceState.getString(EXTRA_SID) == store.currentServer.value) {
            subpage.value = savedInstanceState.getString(EXTRA_OPEN)
            savedInstanceState.getString(EXTRA_TASK)?.let { if (store.openTask.value == null) store.open(it) }
        }
        Push.register(this)
        // A server setup this phone started goes on (setup/PhoneSetupEngine.kt).
        PhoneSetup.resume()
        setContent {
            DreamshiftTheme {
                // Light/dark no longer restarts the activity (configChanges uiMode), and Settings › App › Appearance can
                // differ from the system: the bar icons and the window behind Compose follow the look the app draws.
                val dark = dev.taskdesk.mobile.ui.isAppDark()
                LaunchedEffect(dark) { followLook(dark) }
                val serverKey by store.currentServer.collectAsStateWithLifecycle()
                // Another server is current: every screen starts fresh, nothing remembered of the last server shows.
                androidx.compose.runtime.key(serverKey) {
                val pairing by store.pairing.collectAsStateWithLifecycle()
                val servers by store.servers.collectAsStateWithLifecycle()
                val addingServer by store.addingServer.collectAsStateWithLifecycle()
                // Notifications are asked once the phone is paired with a real Dreamshift, never before it or in the demo
                // (it sends none): the same moment as on the iPhone (Store.swift start).
                LaunchedEffect(pairing) { if (pairing?.isDemo == false) askForNotifications() }
                // A computer waits to be linked again after its security switch: Your computer opens by itself.
                LaunchedEffect(Unit) { store.vault.askRelink.collect { if (it) { store.vault.askRelink.value = false; store.setTab(Store.Tab.SETTINGS); subpage.value = "mac" } } }
                // Only what picks the screen is read here. Each screen collects the flows it shows itself (ChatRoute,
                // TaskListRoute, … below; Google's "defer state reads"): a live event in the open chat, a list poll or
                // a to-do change recomposes that screen, never this root and every screen under it
                // (.claude/rules/mobile-smooth.md, ChatFlowsTest).
                val segment by store.segment.collectAsStateWithLifecycle()
                val open by store.openTask.collectAsStateWithLifecycle()
                val me by store.me.collectAsStateWithLifecycle()
                // Offline changes what every screen offers (view only): rare, and read where the screen is picked.
                val offline by store.offline.collectAsStateWithLifecycle()
                androidx.compose.runtime.SideEffect { ChatPerf.composed(ChatPerf.Scope.ROOT) }
                val savedMe by store.savedMe.collectAsStateWithLifecycle()
                // v0.6.0 rebrand reveal: fresh installs switch silently to Dreamshift; existing users keep Taskdesk until the reveal finishes.
                val brandOv by brandOverride.collectAsStateWithLifecycle()
                var brandRevealedLocal by remember { mutableStateOf(BrandPrefs.isRevealed(this@MainActivity)) }
                LaunchedEffect(pairing, brandRevealedLocal) {
                    if (pairing == null && !brandRevealedLocal) {
                        BrandPrefs.setFreshInstall(this@MainActivity, true)
                        BrandPrefs.setRevealed(this@MainActivity, true)
                        brandRevealedLocal = true
                        BrandIcon.apply(this@MainActivity, Brand.DREAMSHIFT)
                    }
                }
                val brandDecision = remember(pairing, me?.brandRevealed, brandRevealedLocal, brandOv) {
                    val isDemo = pairing?.isDemo == true
                    val existing = pairing != null && !isDemo && !BrandPrefs.isFreshInstall(this@MainActivity)
                    BrandRules.decide(
                        existingUser = existing,
                        revealed = brandRevealedLocal || me?.brandRevealed == true,
                        override = brandOv,
                    )
                }
                LaunchedEffect(me?.brandRevealed) {
                    if (me?.brandRevealed == true && !brandRevealedLocal && brandOv == null) {
                        BrandPrefs.setRevealed(this@MainActivity, true)
                        brandRevealedLocal = true
                        BrandIcon.apply(this@MainActivity, Brand.DREAMSHIFT)
                    }
                }
                // The person's language from the server: the same setting the web uses.
                LaunchedEffect(me?.language) { me?.language?.let { I18n.set(this@MainActivity, it); DreamshiftApp.createChannels(this@MainActivity) } }
                val whoPick by store.who.collectAsStateWithLifecycle()
                // The person's own list settings (PersonalPrefs.kt): Only my tasks keeps the list on Mine.
                val personal by store.personal.collectAsStateWithLifecycle()
                val who = personal.who(whoPick)
                val tab by store.tab.collectAsStateWithLifecycle()
                val hasBrowser by store.hasBrowser.collectAsStateWithLifecycle()
                /** The live view over everything (a card's sign-in page or the chat's globe); "" = what is open. */
                var liveUrl by rememberSaveable { mutableStateOf<String?>(null) }
                // A settings change with Undo (SettingsUndo.kt), in the same toast as a decision's.
                val undoScope = androidx.compose.runtime.rememberCoroutineScope()
                androidx.compose.runtime.DisposableEffect(Unit) {
                    val post: (String, suspend () -> Unit) -> Unit = { text, back -> store.toast.value = Store.Toast(text, undo = { undoScope.launch { runCatching { back() } } }) }
                    SettingsUndo.post = post
                    onDispose { if (SettingsUndo.post === post) SettingsUndo.post = null }
                }
                // Open links in › Server browser (LinkOpening.kt): a tapped link opens in this live view.
                LaunchedEffect(hasBrowser) { LinkOpening.serverBrowser.value = hasBrowser }
                androidx.compose.runtime.DisposableEffect(Unit) {
                    val hook: (String) -> Boolean = { u -> liveUrl = u; true }
                    LinkOpening.live = hook
                    onDispose { if (LinkOpening.live === hook) LinkOpening.live = null }
                }
                // The board or the plain list: the root follows only whether the board is there.
                val hasIssues by store.issues.collectPicked { it != null }
                /** The server's welcome tour: asked once per launch and server after the pairing (GET /api/onboarding). */
                var tour by rememberSaveable { mutableStateOf(false) }
                // The tour opened again from Settings › App (a finished tour starts over instead of closing).
                var tourReplay by rememberSaveable { mutableStateOf(false) }
                var tourChecked by rememberSaveable { mutableStateOf<String?>(null) }
                LaunchedEffect(pairing) {
                    val pr = pairing
                    if (pr != null && !pr.isDemo && tourChecked != pr.host) {
                        tourChecked = pr.host
                        tour = runCatching { Onboarding.unfinished(Api(pr)) }.getOrDefault(false)
                    }
                }
                val shared by store.shared.collectAsStateWithLifecycle()
                val sharePick by store.sharePick.collectAsStateWithLifecycle()
                val sub by subpage.collectAsStateWithLifecycle()
                val bugSheetOpen by store.bugSheet.collectPicked { it != null }
                val bugAsk by store.bugAsk.collectAsStateWithLifecycle()
                /** The account switcher: "limit" or "login" from a task's limit row, "settings" from Settings. */
                var accountSwitch by rememberSaveable { mutableStateOf<String?>(null) }
                // Report a bug: the screenshot of what is on screen now, then the sheet (the sheet itself is not in it).
                LaunchedEffect(bugAsk) {
                    val ask = bugAsk ?: return@LaunchedEffect
                    val shot = Screenshot.capture(this@MainActivity)?.let { b -> Screenshot.jpeg(b).also { b.recycle() } }
                    store.openBugReport(ask, shot)
                }
                // While a request for an SMS code is open and the app is in front, listen for the next SMS (Android asks first).
                // The vault polls every few seconds: the root follows only these two answers of it.
                val smsOpen by store.vault.page.collectPicked { pg -> pg?.sms?.any { it.state == "pending" } == true }
                val vaultPending by store.vault.page.collectPicked { pg -> store.vault.pending(pg).isNotEmpty() }
                LaunchedEffect(smsOpen) { if (smsOpen) SmsConsent.listen(this@MainActivity) }
                LaunchedEffect(sub) { store.vault.openPage(sub != null) }
                // Codes, requests and keys stay out of screenshots and the recent-apps view. The demo's sample requests
                // hold nothing secret, so its approval sheet can be shown (the store screenshots).
                val secret = pairing?.isDemo != true && (sub != null || vaultPending)
                LaunchedEffect(secret) {
                    if (secret) window.addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)
                    else window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)
                }
                var newTask by rememberSaveable { mutableStateOf(false) }
                // Projects (Projects.kt): the project New task starts in, and the project page that is open.
                var newTaskProject by rememberSaveable { mutableStateOf<String?>(null) }
                LaunchedEffect(newTask) { if (!newTask) newTaskProject = null }
                var projectPage by rememberSaveable { mutableStateOf<String?>(null) }
                val projectsInfo by store.projects.collectAsStateWithLifecycle()
                // A page of a task's preview: beside the chat when the window has room (a foldable, two screens, a
                // tablet: ui/Beside.kt), else full screen over the chat.
                // Kept across folding and unfolding (the activity starts again), so the page stays open.
                var preview by rememberSaveable(stateSaver = dev.taskdesk.mobile.ui.PreviewRefSaver) { mutableStateOf<dev.taskdesk.mobile.api.TaskItem.PreviewRef?>(null) }
                val split = dev.taskdesk.mobile.ui.rememberSplit()
                // Another task, or no task: the preview closes.
                var previewFor by rememberSaveable { mutableStateOf(open) }
                if (open != previewFor) { previewFor = open; preview = null }
                // A share link or a page of the server tapped anywhere (LinkOpening.net) or opened from outside.
                val netOpen by netPreview.collectAsStateWithLifecycle()
                LaunchedEffect(netOpen) { netOpen?.let { preview = it; netPreview.value = null } }
                var usageReport by rememberSaveable { mutableStateOf(false) }
                var addAccount by rememberSaveable { mutableStateOf(false) }
                // An agent's Settings page for the open chat (SettingsAsk.kt), over the chat: a page of MainActivity's own
                // (Connectors, Passwords and keys, Your computer, Environments, AI cost) or Settings itself on that page
                // (`settingsOver`; `settingsOverPage`: it opened on a page, whose back goes back to the chat).
                var settingsOver by rememberSaveable { mutableStateOf(false) }
                var settingsOverPage by rememberSaveable { mutableStateOf(false) }
                val openSettingsOver: (String?) -> Unit = { page ->
                    when (page) {
                        "connectors" -> subpage.value = "connectors"
                        "passwords" -> subpage.value = "vault"
                        "mac" -> subpage.value = "mac"
                        "places" -> subpage.value = "devices"
                        "usage" -> usageReport = true
                        else -> { dev.taskdesk.mobile.ui.SettingsNav.page = page; settingsOverPage = page != null; settingsOver = true }
                    }
                }
                // Something shared from another app: "Share to…" first (below), then New task opens with it when picked.
                LaunchedEffect(shared) { if (shared != null && pairing != null) { store.loadNewTask(); newTask = true } }
                LaunchedEffect(sharePick) { if (sharePick != null && pairing != null) store.setTab(Store.Tab.TASKS) }
                // An invite link from outside: connect only after the person says so (Pairing.offer).
                // Keep each AlertDialog in its own unconditionally-called composable: Kotlin 2.1's Compose
                // compiler omits the replace group around one-armed conditional AlertDialog calls, so
                // rememberComposableLambda reads the next sibling's slot (ClassCastException on recomposition).
                val offer by linkOffer.collectAsStateWithLifecycle()
                PairOfferDialog(
                    link = offer,
                    onDismiss = { linkOffer.value = null },
                    onConnect = { link ->
                        linkOffer.value = null
                        // An invite link shows its progress and error in the pairing screen (Store.join). Already
                        // connected, that screen is not showing: the error comes as a note instead (the iPhone's
                        // "Cannot connect" alert), never a silent failure.
                        val wasPaired = store.pairing.value != null
                        store.pair(link) { ok -> if (!ok && wasPaired) store.joinError.value?.let { store.toast.value = Store.Toast(it) } }
                    },
                )
                // A new task that did not start (like the iPhone): its text and files go back into New task on a tap.
                val notStarted by store.notStarted.collectAsStateWithLifecycle()
                NotStartedDialog(
                    info = notStarted,
                    onDismiss = { store.notStarted.value = null },
                    onOpenNew = {
                        store.notStarted.value = null
                        // An open New task keeps the text being typed; the draft waits for the next one.
                        if (!newTask) { store.loadNewTask(); newTaskProject = null; newTask = true }
                    },
                )
                // A wide window (a tablet, an opened foldable, a phone turned): rail, list and chat side by side (Wide.kt).
                val frame = dev.taskdesk.mobile.ui.isWideWindow() && pairing != null
                val fullWidthDefault by Wide.fullWidth(this@MainActivity).collectAsStateWithLifecycle()
                // "Chat full width": the list hidden beside an open task; kept across a fold, an unfold or a turn.
                var listHidden by rememberSaveable { mutableStateOf(false) }
                var openBefore by rememberSaveable { mutableStateOf(open) }
                LaunchedEffect(open) {
                    // A task opened from elsewhere (a notification, a to-do) shows beside the list.
                    if (frame && open != null && open != openBefore && tab != Store.Tab.TASKS) store.setTab(Store.Tab.TASKS)
                    listHidden = Wide.listHidden(listHidden, openBefore, open, fullWidthDefault)
                    openBefore = open
                }
                var replyFocus by remember { mutableStateOf(0) }
                // The tabs, for the bottom bar (narrow) or the rail (wide) and Ctrl+1…4.
                // On a shared server only what waits for me (a teammate's tasks and Bots that ask others are not counted).
                // Until the app knows who it acts as (GET /api/me, else who it was when the list was saved) the Mine filter
                // cannot work: the list shows its shadow rows and no count, instead of everyone's tasks for a moment
                // before it switches to mine.
                val listMe = me ?: savedMe
                // The lists the tabs' badges count: held here, read only inside each badge (NavTab.Icon), so a list poll
                // redraws a badge, not this root.
                val tasksState = store.tasks.collectAsStateWithLifecycle()
                val botsState = store.bots.collectAsStateWithLifecycle()
                val todosState = store.todos.collectAsStateWithLifecycle()
                val brokenLoginsState = store.brokenLogins.collectAsStateWithLifecycle()
                // To-dos: the board (IssuesScreen) when this Dreamshift has it for the phone (GET /api/issues answers), else the plain list.
                val todosTab = if (hasIssues) Store.Tab.ISSUES else Store.Tab.TODOS
                // Bots for the person (Show Bots and the server's flag): the Bots tab shows unless hidden on this device.
                val botsOn = personal.botsOn(me?.caps?.bots)
                val hiddenSections by SideHide.hidden.collectAsStateWithLifecycle()
                val showInbox = personal.inboxOn && pairing?.isDemo == false
                LaunchedEffect(showInbox, tab) { if (!showInbox && tab == Store.Tab.INBOX) store.setTab(Store.Tab.TASKS) }
                val showBotsTab = botsOn
                val showTodosTab = SideHide.isShown(hiddenSections, SideRow.TODOS)
                val showLaterTile = SideHide.isShown(hiddenSections, SideRow.LATER)
                val showScheduledTile = SideHide.isShown(hiddenSections, SideRow.SCHEDULED)
                LaunchedEffect(showBotsTab) { if (!showBotsTab && tab == Store.Tab.BOTS) store.setTab(Store.Tab.TASKS) }
                LaunchedEffect(showTodosTab) { if (!showTodosTab && (tab == Store.Tab.TODOS || tab == Store.Tab.ISSUES)) store.setTab(Store.Tab.TASKS) }
                LaunchedEffect(showLaterTile, showScheduledTile, segment) {
                    if ((segment == Segment.LATER && !showLaterTile) || (segment == Segment.FLOWS && !showScheduledTile)) store.setSegment(Segment.ACTIVE)
                }
                // Chats · Bots · To-dos · Settings (the desktop sidebar's). The server browser is no tab: the Chats
                // screen's globe, a card's sign-in button and Settings open its live view over everything (`liveUrl`).
                val navTabs = listOfNotNull(
                    // Until the app knows who it acts as (GET /api/me, else who it was when the list was saved) the Mine
                    // filter cannot work: no count, instead of everyone's tasks for a moment before it switches to mine.
                    NavTab(tr("Chats"), dev.taskdesk.mobile.ui.Glyphs.ChatTab, tab == Store.Tab.TASKS,
                        badge = { if (listMe == null) 0 else TeamRule.needsMe(ChatHistory.rollUp(tasksState.value), Viewer.of(listMe)).size }) { store.setTab(Store.Tab.TASKS) },
                    if (showBotsTab) NavTab(tr("Bots"), dev.taskdesk.mobile.ui.Glyphs.BotTab, tab == Store.Tab.BOTS,
                        badge = { botsState.value.count { it.needsYou && it.channel == null } }) { store.setTab(Store.Tab.BOTS) } else null,
                    // The plain list counts its open to-dos (the iPhone's badge); the board has none.
                    if (showTodosTab) NavTab(tr("To-dos"), dev.taskdesk.mobile.ui.Glyphs.TodosTab, tab == Store.Tab.TODOS || tab == Store.Tab.ISSUES,
                        badge = { if (hasIssues) 0 else TodoRules.entries(todosState.value.todos, tasksState.value, me?.person).size }) { store.setTab(todosTab) } else null,
                    if (showInbox) NavTab(tr("Inbox"), dev.taskdesk.mobile.ui.Glyphs.InboxTab, tab == Store.Tab.INBOX) { store.setTab(Store.Tab.INBOX) } else null,
                    NavTab(tr("Settings"), dev.taskdesk.mobile.ui.Glyphs.SettingsTab, tab == Store.Tab.SETTINGS, alert = { brokenLoginsState.value > 0 }) { store.setTab(Store.Tab.SETTINGS) },
                )
                // A hardware keyboard (Wide.kt `Shortcuts`; the iPad's keys with Ctrl for ⌘).
                val onKey by androidx.compose.runtime.rememberUpdatedState<(Shortcuts.Key) -> Boolean> { k ->
                    if (pairing == null) false else when (k) {
                        is Shortcuts.Key.Tab -> navTabs.getOrNull(k.index)?.let { t ->
                            // On one page the chat covers the tabs: it closes first.
                            if (!frame) { store.open(null); newTask = false }
                            t.go(); true
                        } ?: false
                        Shortcuts.Key.NewTask -> { store.setTab(Store.Tab.TASKS); if (!newTask) store.loadNewTask(); newTask = true; true }
                        Shortcuts.Key.Refresh -> { store.refresh(); if (open != null && !newTask) replyFocus++; true }
                        Shortcuts.Key.Back -> { onBackPressedDispatcher.onBackPressed(); true }
                        Shortcuts.Key.ToggleList -> if (frame && (open != null || newTask)) { listHidden = !listHidden; true } else false
                        Shortcuts.Key.Archive -> open?.takeIf { !newTask }?.let { id ->
                            if (store.tasks.value.firstOrNull { it.id == id }?.status == "archived") store.unarchive(id) else store.archive(id); true
                        } ?: false
                    }
                }
                androidx.compose.runtime.DisposableEffect(Unit) {
                    onShortcut = { k -> onKey(k) }
                    onDispose { onShortcut = null }
                }
                // The web's main keys (PhoneKeys.kt, web/phonekeys.cases.json). H and a card's number go to the open chat.
                var keyLater by remember { mutableStateOf(0) }
                var keyPick by remember { mutableStateOf<Pair<Int, Int>?>(null) }
                val chatOpen = open != null && !newTask && (!frame || tab == Store.Tab.TASKS)
                val onPhone by androidx.compose.runtime.rememberUpdatedState<(String, Int) -> Boolean> { id, n ->
                    if (pairing == null) false else when (id) {
                        "tasks.new" -> { store.setTab(Store.Tab.TASKS); if (!newTask) store.loadNewTask(); newTask = true; true }
                        "tasks.next", "tasks.previous" -> {
                            // The rows as the list shows them: Pinned on top, then the segment's order.
                            val viewer = Viewer.of(listMe)
                            val listTasks = if (listMe == null) emptyList() else ChatHistory.rollUp(store.tasks.value)
                            val shown = TeamRule.filter(listTasks, who, viewer).filter { it.id !in store.hidden.value }
                            val rows = dev.taskdesk.mobile.ui.listFor(shown, segment, workingChip = me?.workingChip == true, smartOrder = personal.smartOrder, botsOn = botsOn, viewer = viewer)
                            val ids = dev.taskdesk.mobile.ui.sectionsWithPins(rows, shown, segment, viewer.person ?: "").flatMap { it.rows }.map { it.second.id }.distinct()
                            PhoneKeys.step(ids, open, if (id == "tasks.next") 1 else -1)?.let { to ->
                                newTask = false; store.setTab(Store.Tab.TASKS); store.open(to); true
                            } ?: false
                        }
                        "reply.open" -> if (chatOpen) { replyFocus++; true } else false
                        "cards.pick" -> if (chatOpen) { keyPick = ((keyPick?.first ?: 0) + 1) to n; true } else false
                        "task.archive" -> if (chatOpen) onKey(Shortcuts.Key.Archive) else false
                        "task.remind" -> if (chatOpen) { keyLater++; true } else false
                        "task.undo" -> store.toast.value?.undo?.let { u -> store.toast.value = null; u(); true } ?: false
                        "taskdesk.settings" -> { if (!frame) { store.open(null); newTask = false }; store.setTab(Store.Tab.SETTINGS); true }
                        else -> false
                    }
                }
                androidx.compose.runtime.DisposableEffect(Unit) {
                    onPhoneKey = { id, n -> onPhone(id, n).also { if (it) KeyHints.used(this@MainActivity, id) } }
                    onDispose { onPhoneKey = null }
                }
                var newTaskRepeat by rememberSaveable { mutableStateOf(false) }
                // The task list; with a `pick` it is "Share to…" (a row or Bot takes the share, New task on top).
                val taskListFor: @Composable (dev.taskdesk.mobile.ui.ListPick?) -> Unit = { pick ->
                    TaskListRoute(
                        pick, pairing, listMe, who, segment, personal, botsOn, showLaterTile, showScheduledTile, projectsInfo,
                        // Two servers or more: the current one's name in the top bar, with the others to switch to.
                        servers = if (pick == null && servers.size >= 2) dev.taskdesk.mobile.ui.ServerChoice.of(servers, serverKey, onSwitch = { store.switchServer(it) }, onAdd = { store.addingServer.value = true }) else null,
                        onOpen = { id -> newTask = false; if (pick != null) store.shareInto(id) else store.open(id) },
                        onNew = { if (pick != null) store.shareToNew() else { KeyHints.tapped(this@MainActivity, "new"); store.loadNewTask(); newTaskRepeat = false; newTask = true } },
                        onOpenProject = { pid -> newTask = false; store.open(null); projectPage = pid },
                        onNewInProject = { pid -> store.loadNewTask(pid); newTaskProject = pid; newTaskRepeat = false; newTask = true },
                        onBrowser = if (pick == null && hasBrowser) ({ liveUrl = "" }) else null,
                        onNewScheduled = if (pick == null) ({ store.loadNewTask(); newTaskProject = null; newTaskRepeat = true; newTask = true }) else null,
                    )
                }
                val taskList: @Composable () -> Unit = { taskListFor(null) }
                // Settings (its tab, and over the open chat for an agent's Settings page).
                val settingsScreen: @Composable () -> Unit = {
                    val autoNext by store.autoNext.collectAsStateWithLifecycle()
                    val accounts by store.accounts.collectAsStateWithLifecycle()
                    val providers by store.providers.collectAsStateWithLifecycle()
                    val usageRefreshing by store.usageRefreshing.collectAsStateWithLifecycle()
                    val usageLoaded by store.usageLoaded.collectAsStateWithLifecycle()
                    val inUse by store.inUse.collectAsStateWithLifecycle()
                    val bugReports by store.bugReports.collectAsStateWithLifecycle()
                    val brokenLogins by store.brokenLogins.collectAsStateWithLifecycle()
                    val vaultPage by store.vault.page.collectAsStateWithLifecycle()
                    val macPage by store.vault.mac.collectAsStateWithLifecycle()
                    SettingsScreen(
                    me, autoNext, accounts, providers, pairing!!.baseUrl, offline, usageRefreshing,
                    SettingsActions(
                        autoNext = store::setAutoNext,
                        workingChip = store::setWorkingChip,
                        voice = store::setVoice,
                        setChatSteps = store::setChatSteps,
                        refreshUsage = { store.loadUsage(refresh = true) },
                        unpair = store::unpair,
                        reportBug = { store.askBugReport(null) },
                        bugOffers = store::setBugOffers,
                        openTask = store::openNew,
                        passwords = if (pairing?.isDemo == true) null else ({ subpage.value = "vault" }),
                        usageReport = { usageReport = true },
                        addAccount = if (pairing?.isDemo != true && me?.let { it.addsAccounts ?: it.multiplayer } == true) ({ addAccount = true }) else null,
                        devices = { subpage.value = "devices" },
                        loadUsage = { store.loadUsage() },
                        // Always: the connectors that ask you are there on a single computer too.
                        connectors = { subpage.value = "connectors" },
                        brokenLogins = brokenLogins,
                        switchAccount = if (accounts.isNotEmpty()) ({ accountSwitch = "settings" }) else null,
                        computer = if (pairing?.isDemo != true && (macPage?.side == "server" && macPage?.paired != null || vaultPage?.mac != null)) ({ subpage.value = "mac" }) else null,
                        askUpdate = if (pairing?.isDemo == true) null else ({ b -> Api(pairing!!).askServerUpdate(b) }),
                        tour = { tourReplay = true; tour = true },
                        loadServer = if (pairing?.isDemo == true) null else ({ dev.taskdesk.mobile.ui.loadServer(Api(pairing!!), dev.taskdesk.mobile.ui.appBuild(this@MainActivity), dev.taskdesk.mobile.ui.appVersionName(this@MainActivity)) }),
                        loadCare = if (pairing?.isDemo == true) null else ({ Api(pairing!!).care() }),
                        setCare = if (pairing?.isDemo == true) null else ({ body -> Api(pairing!!).setCare(body) }),
                        openUrl = { url -> LinkOpening.open(this@MainActivity, url) },
                        saveName = { n -> store.saveName(n) },
                        namesInAppLanguage = store::setNamesInAppLanguage,
                        // What Settings reads or saves applies to the list at once (Store.applyPersonal).
                        loadPersonal = { Api(pairing!!).personal().also(store::applyPersonal) },
                        savePersonal = { k, v -> Api(pairing!!).savePersonal(k, v).also(store::applyPersonal) },
                        developer = personal.developer,
                        folders = { Api(pairing!!).folders() },
                        loadPicture = { Api(pairing!!).profilePicture() },
                        savePicture = { b -> Api(pairing!!).setProfilePicture(b) },
                        loadSpeech = { Api(pairing!!).speech() },
                        saveSpeech = { b -> Api(pairing!!).saveSpeech(b) },
                        // The web's test (POST /api/speech/test); a server before it: the same path as the mic in the
                        // reply box, speech to text, then Dreamshift's clean-up, timed here.
                        testDictation = { wav ->
                            val api = Api(pairing!!)
                            try {
                                api.speechTest(wav)
                            } catch (e: dev.taskdesk.mobile.api.ApiException) {
                                if (e.code != 403 && e.code != 404) throw e
                                val started = System.currentTimeMillis()
                                val raw = api.dictate(wav)
                                val ms = (System.currentTimeMillis() - started).toDouble()
                                val t = System.currentTimeMillis()
                                val text = if (raw.isBlank()) raw else runCatching { api.cleanup(raw) }.getOrNull()?.ifBlank { null } ?: raw
                                dev.taskdesk.mobile.api.SpeechTestResult(raw = raw, text = text, ms = ms, cleanupMs = (System.currentTimeMillis() - t).toDouble())
                            }
                        },
                        loadSpeechStatus = if (pairing?.isDemo == true) null else ({ Api(pairing!!).speechStatus() }),
                        useSpeechModel = if (pairing?.isDemo == true) null else ({ id -> Api(pairing!!).useSpeechModel(id) }),
                        setSpeechKey = if (pairing?.isDemo == true) null else ({ p, v, u -> Api(pairing!!).setSpeechKey(p, v, u) }),
                        call = if (pairing?.isDemo == true) null else ({ path, method, body -> Api(pairing!!).call(path, method, body, long = path.startsWith("/api/macbrowser") || path == "/api/chromebridge/install").also { if (path == "/api/settings/personal") store.applyPersonalText(it) } }),
                        models = if (pairing?.isDemo == true) null else ({ Api(pairing!!).models() }),
                        openBrowser = { liveUrl = "" },
                        api = if (pairing?.isDemo == true) null else ({ Api(pairing!!) }),
                    ),
                    bugReports = bugReports,
                    pairing = pairing,
                    computerOnline = macPage?.online,
                    usageLoaded = usageLoaded,
                    inUse = inUse,
                    // Dreamshift on one computer alone: the card on top that leads to Add server.
                    serverHint = if (servers.size < 2) ({ store.addingServer.value = true }) else null,
                    )
                }
                val media = remember(pairing) { MediaLoader(pairing?.let { Api(it) }, cacheDir) }
                val voiceOn = me?.micShown != false
                // Every link of a message follows Settings › App › Links › Open links in (LinkOpening), like the iPhone's root openURL.
                val links = remember { object : androidx.compose.ui.platform.UriHandler { override fun openUri(uri: String) = LinkOpening.open(this@MainActivity, uri) } }
                CompositionLocalProvider(LocalMedia provides media, androidx.compose.ui.platform.LocalUriHandler provides links) {
                dev.taskdesk.mobile.ui.WideFrame(
                    on = frame,
                    rail = {
                        NavigationRail(containerColor = LocalPalette.current.bg) {
                            navTabs.forEach { t -> NavigationRailItem(selected = t.selected, onClick = t.go, icon = { t.Icon() }, label = { Text(t.label) }) }
                        }
                    },
                    // A preview beside the chat takes the list's place (the iPhone's browser beside the chat does the same).
                    // "Share to…" is the list itself: on a wide window it takes the whole width, not a second list beside it.
                    showList = tab == Store.Tab.TASKS && !(sharePick != null && pairing != null) && !(listHidden && (open != null || newTask)) && !(split != null && preview != null && open != null),
                    list = { CompositionLocalProvider(dev.taskdesk.mobile.ui.LocalOpenTask provides open) { taskList() } },
                    bottomBar = if (pairing?.isDemo == true && !addingServer && intent?.getBooleanExtra("noDemoBar", false) != true) ({
                        dev.taskdesk.mobile.ui.LeaveDemoBar(onLeave = store::unpair)
                    }) else null,
                ) {
                    var inTabScaffold = false
                    when {
                        pairing == null || addingServer -> {
                            val joining by store.joining.collectAsStateWithLifecycle()
                            val joinError by store.joinError.collectAsStateWithLifecycle()
                            if (addingServer && pairing != null) {
                                // Add server (Settings › Environments, the list's switcher): the code screen with a way back
                                // (no demo); a pairing adds the server and switches to it.
                                PairScreen(onPair = { store.pair(it) }, onBack = { store.addingServer.value = false; store.joinError.value = null }, joining = joining, joinError = joinError, adding = true)
                            } else {
                                // Not paired: the setup wizard's server phase (setup/ServerWizard.kt); a code from the camera
                                // app or a link opens its invite screen, the new server's join code its progress.
                                ServerWizard(
                                    joining = joining, joinError = joinError,
                                    onPair = { store.pair(it) },
                                    onConnect = { code, done -> if (!store.pair(code, done)) done(false) },
                                    onDemo = store::tryDemo,
                                )
                            }
                        }
                        // One-time v0.6.0 rebrand reveal for existing users updating from Taskdesk.
                        brandDecision.showReveal && !tour -> dev.taskdesk.mobile.ui.BrandRevealOverlay {
                            if (brandOv == BrandOverride.REVEAL) {
                                brandOverride.value = BrandOverride.DREAMSHIFT
                            } else {
                                BrandPrefs.setRevealed(this@MainActivity, true)
                                brandRevealedLocal = true
                                BrandIcon.apply(this@MainActivity, Brand.DREAMSHIFT)
                                val pNow = pairing
                                if (pNow != null && !pNow.isDemo) {
                                    lifecycleScope.launch { runCatching { Api(pNow).setBrandRevealed(true) } }
                                }
                            }
                        }
                        // The server's welcome tour after the pairing (once per launch while it is not finished).
                        tour && pairing != null && !pairing!!.isDemo -> OnboardingScreen(
                            Api(pairing!!), shared = me?.multiplayer == true, adds = me?.let { it.addsAccounts ?: it.multiplayer } ?: true,
                            replay = tourReplay,
                            onFinish = { task -> tour = false; tourReplay = false; if (task != null) { store.setTab(Store.Tab.TASKS); store.refresh(); store.open(task) } },
                        )
                        preview != null && pairing != null && (split == null || open == null) ->
                            dev.taskdesk.mobile.ui.PreviewScreen(preview!!, pairing!!.takeUnless { it.isDemo }?.let { Api(it) }, pairing!!.isDemo, taskId = open) { preview = null }
                        liveUrl != null -> dev.taskdesk.mobile.ui.LiveBrowserScreen(Api(pairing!!), pairing!!.isDemo, liveUrl!!.ifEmpty { null }, taskId = open) { liveUrl = null }
                        bugSheetOpen -> {
                            BackHandler { store.closeBugReport() }
                            val bugSheet by store.bugSheet.collectAsStateWithLifecycle()
                            val bugReports by store.bugReports.collectAsStateWithLifecycle()
                            val sending by store.sending.collectAsStateWithLifecycle()
                            val error by store.error.collectAsStateWithLifecycle()
                            bugSheet?.let { sheet -> dev.taskdesk.mobile.ui.BugReportScreen(
                                sheet, sending, error, offline,
                                onBack = store::closeBugReport,
                                onPreview = store::previewBug,
                                onSend = store::sendBug,
                                onGithub = store::bugToGithub,
                                onIssue = store::bugIssue,
                                repo = bugReports?.repo,
                                github = bugReports?.github,
                            ) }
                        }
                        addAccount && pairing != null -> {
                            BackHandler { addAccount = false }
                            dev.taskdesk.mobile.ui.AddAccountScreen(Api(pairing!!), shared = me?.multiplayer == true, adds = me?.let { it.addsAccounts ?: it.multiplayer } == true, onChanged = { store.loadUsage() }, onBack = { addAccount = false })
                        }
                        accountSwitch != null && pairing != null -> {
                            BackHandler { accountSwitch = null }
                            // "login:<task>" / "limit:<task>" from a task's limit row, "settings" from Settings.
                            val switchKind = accountSwitch!!.substringBefore(':')
                            val switchTask = accountSwitch!!.substringAfter(':', "").ifEmpty { null }
                            dev.taskdesk.mobile.ui.AccountSwitchScreen(
                                Api(pairing!!), login = when (switchKind) { "login" -> true; "limit" -> false; else -> null }, offline = offline,
                                taskId = switchTask, taskProvider = switchTask?.let { t -> store.tasks.value.firstOrNull { it.id == t }?.provider },
                                onSwitched = { store.refresh(); store.loadUsage() }, onBack = { accountSwitch = null },
                            )
                        }
                        usageReport && pairing != null -> {
                            BackHandler { usageReport = false }
                            val people by store.people.collectAsStateWithLifecycle()
                            dev.taskdesk.mobile.ui.UsageReportScreen(
                                load = { d, m, waitPlans -> Api(pairing!!).usage(d, m, waitPlans) },
                                setPlan = { account, plan -> Api(pairing!!).setUsagePlan(account, plan) },
                                onBack = { usageReport = false },
                                onOpenTask = { tid -> usageReport = false; store.setTab(Store.Tab.TASKS); store.open(tid) },
                                onLimits = { usageReport = false; dev.taskdesk.mobile.ui.SettingsNav.page = "accounts" },
                                people = people,
                            )
                        }
                        sub != null -> {
                            BackHandler { subpage.value = null }
                            val loginReturn by store.loginReturn.collectAsStateWithLifecycle()
                            val macPage by store.vault.mac.collectAsStateWithLifecycle()
                            if (sub == "mac") dev.taskdesk.mobile.ui.ComputerScreen(store.vault, offline) { subpage.value = null }
                            // Environments, with the network blocks (the old pages Network and "server", Updates and system, open it too).
                            else if (sub == "devices" || sub == "network" || sub == "server") dev.taskdesk.mobile.ui.DevicesScreen(
                                Api(pairing!!), pairing!!, me, windowsOnly = store.vault.computerPlatform == "windows",
                                offline = offline, onDisconnect = { if (servers.size <= 1) subpage.value = null; store.signOut() },
                                servers = dev.taskdesk.mobile.ui.ServerChoice.of(servers, serverKey, onSwitch = { store.switchServer(it) }, onAdd = { store.addingServer.value = true }),
                                onRemove = { store.removeServer(it) },
                            ) { subpage.value = null }
                            else if (sub == "connectors") dev.taskdesk.mobile.ui.ConnectorsScreen(
                                Api(pairing!!), loginReturn, offline, onBroken = { store.brokenLogins.value = it }, onOpenTask = { tid -> subpage.value = null; store.openNew(tid) },
                                vault = if (pairing!!.isDemo) null else store.vault,
                                onGithub = if (pairing!!.isDemo) null else ({ subpage.value = null; dev.taskdesk.mobile.ui.SettingsNav.page = "connector-github" }),
                                server = macPage?.side == "server" || me?.multiplayer == true,
                            ) { subpage.value = null }
                            else if (sub == "keys") dev.taskdesk.mobile.ui.SecretsPage(
                                { path, method, body -> Api(pairing!!).call(path, method, body) }, offline,
                            ) { subpage.value = null }
                            else dev.taskdesk.mobile.ui.ProtectedScreen(store.vault, isServer = macPage?.side == "server" || me?.multiplayer == true, offline = offline) { subpage.value = null }
                        }
                        // An agent's Settings page for the open chat, over it: back from that page (or from Settings' main
                        // page) goes back to the chat.
                        settingsOver && pairing != null -> {
                            val page = dev.taskdesk.mobile.ui.SettingsNav.page
                            LaunchedEffect(page) { if (page == null && settingsOverPage) { settingsOver = false; settingsOverPage = false } }
                            BackHandler(enabled = page == null) { settingsOver = false }
                            settingsScreen()
                        }
                        // "Share to…": what another app shared, for New task or any session I may write into (like
                        // WhatsApp's chat picker): the task list with its views, the Bots and Mine or Everyone.
                        sharePick != null && pairing != null -> {
                            BackHandler { store.sharePick.value = null }
                            taskListFor(dev.taskdesk.mobile.ui.sharePick(sharePick!!) { store.sharePick.value = null })
                        }
                        // On a wide window the new task and the chat take the right column, beside the list (Tasks only).
                        newTask && (!frame || tab == Store.Tab.TASKS) -> {
                            val close = { newTask = false; newTaskRepeat = false; store.shared.value = null }
                            // Back without Start (New task's own Back handler): a waiting draft it took waits again.
                            val back = { text: String, files: List<android.net.Uri> -> newTask = false; newTaskRepeat = false; store.closeNewTask(text, files) }
                            NewTaskRoute(
                                offline, voiceOn, shared,
                                incognitoOn = me?.incognito == true,
                                developer = personal.developer,
                                onBack = back,
                                onDictate = { wav, done -> store.dictateInto(RecordOwner.NEW_TASK, wav, done) },
                                hireApi = if (me?.caps?.bots == true && pairing != null && !pairing!!.isDemo) dev.taskdesk.mobile.api.Api(pairing!!) else null,
                                onStart = { n -> store.newTask(n.prompt, n.cwd, n.place, n.provider, n.modelId, n.files, n.voice, n.incognito, n.traits, n.projectId, n.repeatCron, n.tz) { newTask = false; newTaskRepeat = false } },
                                onOpenTask = { tid -> close(); store.refresh(); store.open(tid) },
                                project = (newTaskProject ?: shared?.projectId)?.let { pid -> projectsInfo?.projects?.firstOrNull { it.id == pid } },
                                projects = projectsInfo?.projects.orEmpty(),
                                startRepeat = newTaskRepeat,
                                api = pairing?.takeUnless { it.isDemo }?.let { Api(it) },
                            )
                        }
                        open != null && (!frame || tab == Store.Tab.TASKS) -> {
                            val id = open!!
                            BackHandler { store.open(null) }
                            val chat: @Composable () -> Unit = {
                                ChatRoute(
                                    id, pairing, me, personal, offline, voiceOn, hasBrowser, split != null,
                                    replyFocus = replyFocus, keyLater = keyLater, keyPick = keyPick,
                                    wide = if (frame) dev.taskdesk.mobile.ui.WideToggle(listHidden) { listHidden = !listHidden } else null,
                                    openLive = { u -> liveUrl = u },
                                    openPreview = { pv -> preview = pv },
                                    switchAccount = { login -> accountSwitch = (if (login) "login" else "limit") + ":" + id },
                                    openSettings = openSettingsOver,
                                )
                            }
                            val pv = preview
                            if (split != null && pv != null && pairing != null) {
                                dev.taskdesk.mobile.ui.BesideLayout(split, chat) {
                                    // key: another page starts its own WebView.
                                    androidx.compose.runtime.key(pv.url, pv.at) {
                                        dev.taskdesk.mobile.ui.PreviewScreen(pv, pairing!!.takeUnless { it.isDemo }?.let { Api(it) }, pairing!!.isDemo, beside = true, taskId = id) { preview = null }
                                    }
                                }
                            } else chat()
                        }
                        // A project's page (read only): its chats open like the list's, New task starts one in it.
                        projectPage != null && pairing != null && (!frame || tab == Store.Tab.TASKS) && projectsInfo?.projects?.any { it.id == projectPage } == true -> {
                            val pid = projectPage!!
                            BackHandler { projectPage = null }
                            val folders by store.folders.collectAsStateWithLifecycle()
                            val api = Api(pairing!!)
                            dev.taskdesk.mobile.ui.ProjectScreen(
                                projectsInfo!!.projects.first { it.id == pid },
                                load = { api.projectTasks(pid) },
                                loadFiles = { api.projectFiles(pid) },
                                onAddFile = { name, text -> api.addProjectFile(pid, name, text) },
                                onRemoveFile = { fileId -> api.removeProjectFile(pid, fileId) },
                                onEdit = { cwd, instructions, icon, color -> store.editProject(pid, cwd, instructions, icon, color) },
                                onRemove = { store.removeProject(pid) },
                                folders = folders,
                                offline = offline,
                                person = Viewer.of(me).person ?: "",
                                onBack = { projectPage = null },
                                onOpen = { t -> store.openLoaded(t) },
                                onNew = { store.loadNewTask(pid); newTaskProject = pid; newTask = true },
                            )
                        }
                        else -> {
                            inTabScaffold = true
                            Scaffold(
                            containerColor = LocalPalette.current.bg,
                            bottomBar = {
                                // A wide window has the rail instead (WideFrame).
                                if (!frame) NavigationBar(containerColor = LocalPalette.current.bg) {
                                    navTabs.forEach { t -> NavigationBarItem(selected = t.selected, onClick = t.go, icon = { t.Icon() }, label = { Text(t.label) }) }
                                }
                            },
                        ) { pad ->
                            Box(Modifier.padding(bottom = pad.calculateBottomPadding()).consumeWindowInsets(androidx.compose.foundation.layout.PaddingValues(bottom = pad.calculateBottomPadding()))
                                .readablePage(frame && tab in setOf(Store.Tab.BOTS, Store.Tab.TODOS, Store.Tab.SETTINGS))) {
                                // Each tab collects the flows it shows in its own branch: this Scaffold's content is that screen.
                                when (if (tab == Store.Tab.TODOS && hasIssues) Store.Tab.ISSUES else tab) {
                                    // Wide: the list is in its column; the right one waits for a task.
                                    Store.Tab.TASKS -> if (frame) dev.taskdesk.mobile.ui.NoTaskOpen() else taskList()
                                    Store.Tab.INBOX -> if (showInbox) androidx.compose.runtime.key(pairing) {
                                        dev.taskdesk.mobile.ui.InboxScreen(remember(pairing) { Api(pairing!!) }, store.inboxChannels, offline) { id ->
                                            store.setTab(Store.Tab.TASKS)
                                            store.open(id)
                                        }
                                    }
                                    Store.Tab.TODOS -> {
                                        val todos by store.todos.collectAsStateWithLifecycle()
                                        val tasks by store.tasks.collectAsStateWithLifecycle()
                                        val error by store.error.collectAsStateWithLifecycle()
                                        val handingTodo by store.handingTodo.collectAsStateWithLifecycle()
                                        val todosLoaded by store.todosLoaded.collectAsStateWithLifecycle()
                                        TodosScreen(
                                        TodoRules.entries(todos.todos, tasks, me?.person), todos.groups, offline, error,
                                        TodoActions(
                                            save = { tid, text, notes, group, due, remind -> if (tid == null) store.addTodo(text, notes, group, due, remind) else store.editTodo(tid, text, notes, group, due, remind) },
                                            tick = { e -> if (e.ownId != null) store.setTodoDone(e.ownId, true) else if (e.taskId != null && e.index != null) store.action(e.taskId, "todo", mapOf("index" to e.index, "done" to true)) },
                                            delete = store::deleteTodo,
                                            openTask = { tid -> store.setTab(Store.Tab.TASKS); store.open(tid) },
                                            untick = { d -> if (d.ownId != null) store.setTodoDone(d.ownId, false) else if (d.taskId != null && d.index != null) store.action(d.taskId, "todo", mapOf("index" to d.index, "done" to false)) },
                                            addGroup = store::addTodoGroup,
                                            editGroup = { g, name, color -> store.editTodoGroup(g, name, color) },
                                            removeGroup = { store.deleteTodoGroup(it) },
                                            handOff = store::todoToAgent,
                                        ),
                                        agentStatus = { id -> tasks.firstOrNull { it.id == id }?.status },
                                        handing = handingTodo,
                                        done = { f -> TodoRules.done(todos.todos, tasks, me?.person, f) },
                                        loading = !todosLoaded,
                                        )
                                    }
                                    Store.Tab.ISSUES -> {
                                        val list by store.issues.collectAsStateWithLifecycle()
                                        val tasks by store.tasks.collectAsStateWithLifecycle()
                                        val issueView by store.issueView.collectAsStateWithLifecycle()
                                        val handingTodo by store.handingTodo.collectAsStateWithLifecycle()
                                        list?.let { issues ->
                                            dev.taskdesk.mobile.ui.IssuesScreen(
                                                issues, tasks, issueView, offline, personal.todoSimple,
                                                dev.taskdesk.mobile.ui.IssueActions(
                                                    view = store::setIssueView,
                                                    edit = { i, f -> store.editIssue(i, f) },
                                                    done = store::issueDone,
                                                    add = store::addIssue,
                                                    delete = store::deleteIssue,
                                                    newGroup = store::newIssueGroup,
                                                    changeTag = store::changeTag,
                                                    openTask = { tid -> store.setTab(Store.Tab.TASKS); store.open(tid) },
                                                    refresh = store::loadIssues,
                                                    setStyle = store::setTodoStyle,
                                                    handOff = store::issueToAgent,
                                                ),
                                                handing = handingTodo,
                                                doneMs = personal.doneWindowMs,
                                            )
                                        } ?: androidx.compose.foundation.layout.Column(androidx.compose.ui.Modifier.fillMaxSize()) {
                                            dev.taskdesk.mobile.ui.TodoListSkeleton()
                                        }
                                    }
                                    Store.Tab.BOTS -> {
                                        val bots by store.bots.collectAsStateWithLifecycle()
                                        val tasks by store.tasks.collectAsStateWithLifecycle()
                                        val loaded by store.loaded.collectAsStateWithLifecycle()
                                        val refreshing by store.refreshing.collectAsStateWithLifecycle()
                                        val people by store.people.collectAsStateWithLifecycle()
                                        dev.taskdesk.mobile.ui.BotsScreen(
                                        bots, pairing = pairing!!, person = me?.person,
                                        // Ended Bots: the archived Bots (the task list always carries Bots), newest first.
                                        ended = tasks.filter { it.bot != null && it.status == "archived" }.sortedByDescending { it.archivedTime },
                                        loaded = loaded, offline = offline, refreshing = refreshing,
                                        onRefresh = { store.pullRefresh(); store.loadBots() },
                                        onOpen = { tid -> store.open(tid) },
                                        botSheet = { id, close ->
                                            androidx.compose.runtime.LaunchedEffect(id) { store.loadBots() }
                                            tasks.firstOrNull { it.id == id }?.let { t ->
                                                dev.taskdesk.mobile.ui.BotSheet(t, bots.firstOrNull { it.id == id }, offline,
                                                    run = { name, body, done -> store.botAction(id, name, body, done) }, onDismiss = close,
                                                    previewTracking = { goalId, done -> store.previewGoalTracking(id, goalId, done) },
                                                    bots = bots, shared = me?.multiplayer == true || (pairing?.isDemo == true && people.isNotEmpty()), me = me?.person, people = people,
                                                    flash = { text -> store.toast.value = Store.Toast(text) })
                                            }
                                        },
                                        )
                                    }
                                    Store.Tab.SETTINGS -> settingsScreen()
                                }
                            }
                            }
                        }
                    }
                    if (pairing != null) dev.taskdesk.mobile.ui.ApprovalPopup(store.vault)
                    val editing = newTask || sharePick != null || bugSheetOpen || addAccount || accountSwitch != null || addingServer
                    NotificationDestination(store, editing) { page ->
                        preview = null
                        liveUrl = null
                        usageReport = false
                        addAccount = false
                        accountSwitch = null
                        subpage.value = page?.takeIf { it == "vault" || it == "mac" }
                        settingsOver = false
                        newTask = false
                    }
                    // A priority task entered Needs you while its chat is not open: the banner at the top. Below it, a voice
                    // recording whose box no screen shows (another task, the list, New task closed): it goes on until the
                    // person ends it (Recordings).
                    HeadsUpAndRecording(
                        Modifier.align(Alignment.TopCenter), pairing != null && liveUrl == null, pairing != null, offline,
                        onOpenBox = { box ->
                            subpage.value = null; usageReport = false; liveUrl = null
                            store.setTab(Store.Tab.TASKS)
                            if (box == RecordOwner.NEW_TASK) { if (!newTask) store.loadNewTask(); newTask = true } else { newTask = false; store.open(box) }
                        },
                    )
                    // The shortcut hint after a tap on a main action with a keyboard connected (PhoneKeys.kt).
                    val bottomBar = inTabScaffold && !frame
                    dev.taskdesk.mobile.ui.KeyHintPill(Modifier.align(Alignment.BottomCenter), bottomBar = bottomBar)
                    ToastHost(Modifier.align(Alignment.BottomCenter), bottomBar = bottomBar)
                }
                }
                }
            }
        }
    }

    /** The task list (or "Share to…" with a `pick`): it collects the list and everything it shows itself, so a list
     *  poll redraws the list, not the root (MainActivity's setContent) and the screens beside it. */
    @Composable
    private fun TaskListRoute(
        pick: dev.taskdesk.mobile.ui.ListPick?,
        pairing: Pairing?,
        listMe: dev.taskdesk.mobile.api.Me?,
        who: Who,
        segment: Segment,
        personal: PersonalPrefs,
        botsOn: Boolean,
        showLater: Boolean,
        showScheduled: Boolean,
        projectsInfo: ProjectsInfo?,
        servers: dev.taskdesk.mobile.ui.ServerChoice?,
        onOpen: (String) -> Unit,
        onNew: () -> Unit,
        onOpenProject: (String) -> Unit,
        onNewInProject: (String) -> Unit,
        onBrowser: (() -> Unit)?,
        onNewScheduled: (() -> Unit)?,
    ) {
        androidx.compose.runtime.SideEffect { ChatPerf.composed(ChatPerf.Scope.LIST) }
        val tasks by store.tasks.collectAsStateWithLifecycle()
        val loaded by store.loaded.collectAsStateWithLifecycle()
        val error by store.error.collectAsStateWithLifecycle()
        val offline by store.offline.collectAsStateWithLifecycle()
        val me by store.me.collectAsStateWithLifecycle()
        val bots by store.bots.collectAsStateWithLifecycle()
        val people by store.people.collectAsStateWithLifecycle()
        val hiddenRows by store.hidden.collectAsStateWithLifecycle()
        val updating by store.updating.collectAsStateWithLifecycle()
        val listAt by store.listAt.collectAsStateWithLifecycle()
        val refreshing by store.refreshing.collectAsStateWithLifecycle()
        val archiveMore by store.archiveMore.collectAsStateWithLifecycle()
        val archiveSearchResults by store.archiveSearchResults.collectAsStateWithLifecycle()
        val archiveSearchMore by store.archiveSearchMore.collectAsStateWithLifecycle()
        val archiveSearchLoading by store.archiveSearchLoading.collectAsStateWithLifecycle()
        val archiveSearchQuery by store.archiveSearchQuery.collectAsStateWithLifecycle()
        val archiveSearchFailed by store.archiveSearchFailed.collectAsStateWithLifecycle()
        val systemStatus by store.system.collectAsStateWithLifecycle()
        val systemHiddenDay by store.systemHiddenDay.collectAsStateWithLifecycle()
        val fixingSystem by store.fixingSystem.collectAsStateWithLifecycle()
        val meshNoticeClosed by store.meshNoticeClosed.collectAsStateWithLifecycle()
        val sharedNoticeClosed by store.sharedNoticeClosed.collectAsStateWithLifecycle()
        val foldedProjects by store.foldedProjects.collectAsStateWithLifecycle()
        val folders by store.folders.collectAsStateWithLifecycle()
        // Until the app knows who it acts as (GET /api/me, else who it was when the list was saved) the Mine filter
        // cannot work: the list shows its shadow rows and no count, instead of everyone's tasks for a moment before it
        // switches to mine.
        val listTasks = remember(listMe, tasks) { if (listMe == null) emptyList() else ChatHistory.rollUp(tasks) }
        val listLoaded = loaded && listMe != null
        // The tile needs the whole archive count, even when none of its pages have been opened.
        val archiveKey = remember(listTasks) { listTasks.filter { it.status == "archived" }.associate { it.id to it.owner } }
        var counts by remember(pairing, archiveKey, offline) { mutableStateOf<dev.taskdesk.mobile.api.ArchiveCounts?>(null) }
        LaunchedEffect(pairing, listLoaded, archiveKey, offline) {
            val p = pairing ?: return@LaunchedEffect
            if (!listLoaded || offline || p.isDemo) return@LaunchedEffect
            counts = try { Api(p).archiveCounts() }
            catch (e: kotlinx.coroutines.CancellationException) { throw e }
            catch (_: Exception) { dev.taskdesk.mobile.api.ArchiveCounts() }
        }
        TaskListScreen(
            listTasks, listLoaded, error, segment, store::setSegment,
            onOpen = onOpen,
            onNew = onNew,
            workingChip = me?.workingChip == true, offline = offline, bots = bots,
            viewer = Viewer.of(listMe), who = who, onWho = store::setWho, people = people,
            whoShown = personal.whoShown(Viewer.of(listMe).shared), smartOrder = personal.smartOrder, botsOn = botsOn,
            hidden = hiddenRows, updating = updating, refreshing = refreshing, listAt = listAt,
            // Who the list comes from, as the iPhone's Host.name: the server on a shared one, else Dreamshift.
            host = if (listMe?.multiplayer == true) tr("the server") else "Dreamshift", // i18n-ignore: product name
            onRefresh = store::pullRefresh, onRowAction = store::listAction, onPin = store::setPin, onSeen = store::markSeen,
            onPriority = { t, on, minutes -> store.setPriority(t.id, on, minutes) },
            archiveMore = archiveMore,
            archiveLoading = counts == null && pairing?.isDemo == false,
            archiveTotal = if (pairing?.isDemo == true) archiveKey.size else counts?.total,
            archiveMine = if (pairing?.isDemo == true) archiveKey.size else counts?.mine,
            onArchiveMore = store::loadArchive,
            archiveSearchResults = archiveSearchResults, archiveSearchMore = archiveSearchMore, archiveSearchLoading = archiveSearchLoading,
            archiveSearchQuery = archiveSearchQuery, archiveSearchFailed = archiveSearchFailed,
            onArchiveSearch = store::searchArchive,
            onRename = store::renameRow,
            onMoveProject = { t, pid -> store.moveTaskToProject(t.id, pid) },
            onRemindAt = store::remindRow,
            pick = pick,
            systemNotice = systemStatus?.takeIf { it.hasProblem && (!it.canHide || systemHiddenDay != Store.localDay()) },
            fixingSystem = fixingSystem,
            onFixSystem = if (!Viewer.of(listMe).shared || me?.admin == true) store::fixSystem else null,
            onHideSystem = store::hideSystemNotice,
            meshNotice = (if (meshNoticeClosed) null else ServerInfo.meshNotice(me?.meshSwitch)) ?: (if (sharedNoticeClosed) null else ServerInfo.sharedChatsNotice(me?.sharedChats)),
            onCloseMesh = store::closeMeshNotice,
            servers = servers,
            projects = projectsInfo, foldedProjects = foldedProjects, onFoldProject = store::toggleProject, onSort = store::setListSort,
            onOpenProject = onOpenProject,
            onNewInProject = onNewInProject,
            onCreateProject = store::createProject,
            onEditProject = store::editProject,
            onRemoveProject = store::removeProject,
            folders = folders,
            onBrowser = onBrowser,
            showLater = showLater,
            showScheduled = showScheduled,
            onNewScheduled = onNewScheduled,
            onScheduleAction = if (pick == null) ({ tid, act, body -> store.act(tid, act, body) {} }) else null,
        )
    }

    /** New task: the folders, places, models and drafts it offers are collected here, not at the root. */
    @Composable
    private fun NewTaskRoute(
        offline: Boolean,
        voiceOn: Boolean,
        shared: Store.Shared?,
        incognitoOn: Boolean,
        developer: Boolean,
        onBack: (String, List<android.net.Uri>) -> Unit,
        onDictate: (ByteArray, (String) -> Unit) -> Unit,
        hireApi: Api?,
        onStart: (dev.taskdesk.mobile.ui.NewTask) -> Unit,
        onOpenTask: (String) -> Unit,
        project: Project?,
        projects: List<Project>,
        startRepeat: Boolean,
        api: Api?,
    ) {
        val folders by store.folders.collectAsStateWithLifecycle()
        val places by store.places.collectAsStateWithLifecycle()
        val models by store.models.collectAsStateWithLifecycle()
        val providers by store.providers.collectAsStateWithLifecycle()
        val favorites by store.favorites.collectAsStateWithLifecycle()
        val sending by store.sending.collectAsStateWithLifecycle()
        val error by store.error.collectAsStateWithLifecycle()
        val bots by store.bots.collectAsStateWithLifecycle()
        val waitingDrafts by store.waitingDrafts.collectAsStateWithLifecycle()
        val newTaskLoading by store.newTaskLoading.collectAsStateWithLifecycle()
        val modelsLoaded by store.modelsLoaded.collectAsStateWithLifecycle()
        NewTaskScreen(
            folders, places, models, providers, favorites, store::toggleFavorite, sending, error, offline, voiceOn, shared,
            incognitoOn = incognitoOn,
            developer = developer,
            onBack = onBack,
            onDictate = onDictate,
            hireApi = hireApi, bots = bots,
            onStart = onStart,
            onOpenTask = onOpenTask,
            project = project,
            projects = projects,
            onCreateProject = store::createProject,
            moreWaiting = waitingDrafts.isNotEmpty(),
            loading = newTaskLoading,
            modelsLoaded = modelsLoaded,
            startRepeat = startRepeat,
            api = api,
            failedDictations = store.failedDictations,
        )
    }

    /**
     * The open chat: it collects its events and what it shows of the store itself, and follows the task list only
     * through its own row, tabs, Bot and people (`collectPicked`), so a list poll that changes another chat does not
     * recompose it, and a live event here recomposes only the chat (not the root, the list or the tab bar).
     */
    @Composable
    private fun ChatRoute(
        id: String,
        pairing: Pairing?,
        me: dev.taskdesk.mobile.api.Me?,
        personal: PersonalPrefs,
        offline: Boolean,
        voiceOn: Boolean,
        hasBrowser: Boolean,
        besideRoom: Boolean,
        replyFocus: Int,
        keyLater: Int,
        keyPick: Pair<Int, Int>?,
        wide: dev.taskdesk.mobile.ui.WideToggle?,
        openLive: (String) -> Unit,
        openPreview: (dev.taskdesk.mobile.api.TaskItem.PreviewRef) -> Unit,
        switchAccount: (Boolean) -> Unit,
        openSettings: (String?) -> Unit,
    ) {
        val events by store.events.collectAsStateWithLifecycle()
        val sending by store.sending.collectAsStateWithLifecycle()
        val error by store.error.collectAsStateWithLifecycle()
        val chatLoaded by store.chatLoaded.collectAsStateWithLifecycle()
        val chatOlder by store.chatOlder.collectAsStateWithLifecycle()
        val chatLoadError by store.chatLoadError.collectAsStateWithLifecycle()
        val sharedIn by store.sharedInto.collectPicked { it?.takeIf { s -> s.first == id }?.second }
        val task by store.tasks.collectPicked { l -> l.firstOrNull { it.id == id } }
        // The agent's Settings page for this chat (`ui` open_local_browser "#/settings/…"): over the chat once, when the chat
        // is open; an ask of another chat waits on its task until the person opens that one (SettingsAsk.kt).
        val settingsAsk = task?.settingsAsk
        LaunchedEffect(id, settingsAsk, me?.person) {
            val ctx = this@MainActivity
            if (settingsAsk != null && SettingsAsk.opens(settingsAsk, me?.person, SettingsAsk.seen(ctx, id), SettingsAsk.since(ctx))) {
                SettingsAsk.mark(ctx, id, settingsAsk.at)
                openSettings(SettingsAsk.page(settingsAsk.url))
            }
        }
        val tabs by store.tasks.collectPicked { l -> l.find { it.id == id }?.let { ChatHistory.tabs(it, l) }.orEmpty() }
        val bot by store.bots.collectPicked { l -> l.firstOrNull { it.id == id && it.channel == null } }
        val people by store.people.collectAsStateWithLifecycle()
        val peopleList by store.people.collectPicked { it.values.toList() }
        val places by store.places.collectAsStateWithLifecycle()
        val models by store.models.collectAsStateWithLifecycle()
        val modelsLoaded by store.modelsLoaded.collectAsStateWithLifecycle()
        val providers by store.providers.collectAsStateWithLifecycle()
        val favorites by store.favorites.collectAsStateWithLifecycle()
        val api = remember(pairing) { pairing?.takeUnless { it.isDemo }?.let { Api(it) } }
        // Made once per chat (and person's route mode): new ones on every recomposition recomposed the whole open card.
        val actions = remember(id, personal.routeMode) {
            TaskActions(
                later = { store.remind(id, it) },
                archive = { store.archive(id) },
                unarchive = { store.unarchive(id) },
                stop = { store.stop(id) },
                resume = { store.resume(id) },
                rename = { store.rename(id, it) },
                model = { prov, m -> store.setModel(id, prov, m) },
                traits = { t -> store.setTraits(id, t) },
                routeMode = { m -> store.setRouteMode(id, m) },
                pin = { on -> store.tasks.value.firstOrNull { it.id == id }?.let { store.setPin(it, on) } },
                continueOn = { offer, done -> store.continueOn(id, offer, done) },
                personRouteMode = personal.routeMode ?: "balanced",
                loadLinear = store::linearIssues,
                loadLimitOffers = store::limitOffers,
                loadModels = store::loadModels,
                reportBug = { store.askBugReport(id) },
                exportMarkdown = { store.exportMarkdown(id) },
                priority = { on, minutes -> store.setPriority(id, on, minutes) },
                startNow = { store.startNow(id) },
                act = { name, body, done -> store.act(id, name, body, done) },
                loadPlaces = store::loadPlaces,
            )
        }
        val putBack by store.putBack.collectPicked { it?.takeIf { b -> b.taskId == id }?.text }
        val reply = remember(putBack) {
            ReplyActions(
                send = { text, askId, files, voice, failed -> store.reply(text, askId, files, voice, failed) },
                dictate = store::dictate,
                dictateInto = store::dictateInto,
                failedDictations = store.failedDictations,
                retryKept = store::retryKept,
                editKept = store::editKept,
                putBack = putBack,
                putBackTaken = { store.putBack.value = null },
            )
        }
        ChatScreen(
            task, events, sending, error,
            boxId = id,
            openTask = { tid -> store.setTab(Store.Tab.TASKS); store.open(tid) },
            tabs = tabs,
            own = task?.let { TeamRule.isMine(it, Viewer.of(me)) } == true,
            fullContext = personal.fullContext,
            people = peopleList,
            openChat = store::open,
            archiveSide = store::archiveSide,
            branch = { eventId -> store.branch(id, eventId) },
            deleteChat = { store.deleteChat(id) },
            navigate = { page ->
                store.open(null)
                if (page != "search") {
                    store.setTab(Store.Tab.SETTINGS)
                    if (page == "connectors") subpage.value = page
                    else dev.taskdesk.mobile.ui.SettingsNav.page = page.takeIf { it.isNotBlank() }
                }
            },
            chatLoaded = chatLoaded,
            chatSteps = me?.chatSteps,
            loadError = chatLoadError,
            onRetryLoad = store::reloadChat,
            olderEvents = chatOlder,
            onLoadEarlier = store::loadEarlierChat,
            onLoadAllEarlier = { store.loadAllEarlierChat() },
            onDropEarlier = store::dropEarlierChat,
            sharedIn = sharedIn,
            onSharedTaken = { store.sharedInto.value = null },
            // Made once per chat: a new CardActions on every refresh of the task list (each step of a
            // working agent) recomposed the whole open card, a decision stack too, while it was scrolled.
            cards = remember(id) { cardActions(id) { u -> openLive(u.orEmpty()) } },
            openBrowser = if (hasBrowser) ({ openLive("") }) else null,
            openPreview = openPreview,
            // The Previews list's dev servers (not in the demo).
            previewApi = api,
            // With room beside the chat a page the agent opens shows there at once; else a banner offers it.
            previewBeside = besideRoom,
            me = me?.person,
            botSheet = { close ->
                androidx.compose.runtime.LaunchedEffect(id) { store.loadBots() }
                val bots by store.bots.collectAsStateWithLifecycle()
                task?.let { t ->
                    dev.taskdesk.mobile.ui.BotSheet(t, bots.firstOrNull { it.id == id }, offline,
                        run = { name, body, done -> store.botAction(id, name, body, done) }, onDismiss = close,
                        previewTracking = { goalId, done -> store.previewGoalTracking(id, goalId, done) },
                        // The demo has people for its Bots (Demo.kt), so their sheets show the shared rows too.
                        bots = bots, shared = me?.multiplayer == true || (pairing?.isDemo == true && people.isNotEmpty()), me = me?.person, people = people,
                        flash = { text -> store.toast.value = Store.Toast(text) })
                }
            },
            nameOf = { pid -> PeopleRules.name(pid, people) },
            owner = task?.let { PeopleRules.teammate(it, Viewer.of(me), people) },
            onAccounts = switchAccount,
            actions = actions,
            places = places,
            developer = personal.developer,
            bot = bot,
            reply = reply,
            offline = offline,
            voiceOn = voiceOn,
            models = models,
            modelsLoaded = modelsLoaded,
            providers = providers,
            favorites = favorites,
            onToggleFavorite = store::toggleFavorite,
            onBack = { store.open(null) },
            wide = wide,
            replyFocus = replyFocus,
            keyLater = keyLater,
            keyPick = keyPick,
            setupAction = api?.let { a -> { SetupChecklistButton(a, id) } },
            approvals = {
                val vaultPage by store.vault.page.collectAsStateWithLifecycle()
                val mine = store.vault.pending(vaultPage).filter { it.taskId == id }
                val busy by store.vault.busy.collectAsStateWithLifecycle()
                dev.taskdesk.mobile.ui.ApprovalsCard(mine, onShow = store.vault::show,
                    denyFromCard = store.vault::deny, busy = busy)
            },
        )
    }

    /** The toast: it collects its flow itself, so a toast coming and going redraws only itself. */
    @Composable
    private fun ToastHost(modifier: Modifier, bottomBar: Boolean = false) {
        val toast by store.toast.collectAsStateWithLifecycle()
        val active = toast ?: return
        ToastBar(active, modifier, bottomBar = bottomBar, onNext = { n -> store.toast.value = null; store.open(n) }, onDone = { if (store.toast.value === active) store.toast.value = null })
    }

    /** A priority task entered Needs you while its chat is not open: the banner at the top. Below it, a voice recording
     *  whose box no screen shows (another task, the list, New task closed): it goes on until the person ends it
     *  (Recordings). Both collect their flows here, not at the root. */
    @Composable
    private fun HeadsUpAndRecording(modifier: Modifier, bannerOn: Boolean, paired: Boolean, offline: Boolean, onOpenBox: (String) -> Unit) {
        val headsUp by store.headsUp.collectAsStateWithLifecycle()
        androidx.compose.foundation.layout.Column(modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
            val banner = headsUp?.takeIf { bannerOn }
            if (banner != null) {
                dev.taskdesk.mobile.ui.PriorityBanner(
                    banner,
                    onOpen = { store.notificationTap.value = Store.NotificationTap(null, banner.id) },
                    onLater = store::laterHeadsUp,
                    peek = dev.taskdesk.mobile.ui.PeekActions(store::openAskOf) { text, askId -> store.quickAnswer(banner, text, askId) },
                    offline = offline,
                )
            }
            if (paired) {
                val tasks by store.tasks.collectAsStateWithLifecycle()
                dev.taskdesk.mobile.ui.RecordingPill(
                    title = { box -> if (box == RecordOwner.NEW_TASK) tr("New chat") else tasks.firstOrNull { it.id == box }?.let { IssueKey.split(it.title).title }?.ifBlank { null } ?: tr("Reply") },
                    modifier = if (banner == null) Modifier.statusBarsPadding() else Modifier,
                    onOpen = onOpenBox,
                    send = { box, wav -> VoiceOutbox.send(this@MainActivity, box, wav, "") },
                )
            }
        }
    }

    // A passkey belongs to the site's origin. The browser handles the Custom Tab, and only the
    // activity launched for this request can be dismissed. No permission to control other tabs.
    private val approvalRequest = 7134
    private var approvalWatch: kotlinx.coroutines.Job? = null

    @Suppress("DEPRECATION")
    private fun openApproval(taskId: String, card: dev.taskdesk.mobile.api.ChatEvent) {
        val approval = card.approval ?: return
        if (approval.gone() || Uri.parse(approval.url).scheme != "https") return
        val paired = store.pairing.value ?: return
        val page = Intent(Intent.ACTION_VIEW, Uri.parse(approval.url))
            .putExtras(Bundle().apply { putBinder("android.support.customtabs.extra.SESSION", null) })
        try {
            startActivityForResult(page, approvalRequest)
        } catch (_: android.content.ActivityNotFoundException) {
            Toast.makeText(this, tr("Could not open the link."), Toast.LENGTH_LONG).show()
            return
        }
        approvalWatch?.cancel()
        approvalWatch = lifecycleScope.launch {
            val api = Api(paired)
            // MainActivity stops its list poll under the tab. Read only this chat until the card
            // closes or the person leaves the page. A lost connection never counts as approval.
            while (store.pairing.value == paired) {
                delay(3000)
                // The chat's end, where the card waits (a Bot's whole chat, every 3 s, was 100 MB).
                val updated = runCatching { api.events(taskId, limit = dev.taskdesk.mobile.api.ChatPage.SIZE) }.getOrNull()
                    ?.firstOrNull { it.id == card.id && it.approval?.url == approval.url }
                if (approval.gone() || updated?.answered == true || updated?.closed != null ||
                    updated?.approval?.done != null || updated?.approval?.gone() == true) {
                    finishActivity(approvalRequest)
                    break
                }
            }
        }
    }

    @Deprecated("Only the Custom Tab uses the legacy request id to call finishActivity")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == approvalRequest) approvalWatch?.cancel()
    }

    private fun cardActions(id: String, openBrowser: (String?) -> Unit) = CardActions(
        pick = { card, indices ->
            store.pick(card, indices) {
                store.open(null)
                store.setTab(Store.Tab.SETTINGS)
                dev.taskdesk.mobile.ui.SettingsNav.page = "residential-ip"
            }
        },
        pickNote = { card, indices, note ->
            store.pick(card, indices, note) {
                store.open(null)
                store.setTab(Store.Tab.SETTINGS)
                dev.taskdesk.mobile.ui.SettingsNav.page = "residential-ip"
            }
        },
        skip = { card, note -> store.skipCard(card, note) },
        openApproval = { card -> openApproval(id, card) },
        explain = { cardId, i, text -> store.explain(cardId, i, text) },
        remindOption = { card, i -> store.remindFrom(id, mapOf("askId" to card.id, "option" to i)) },
        remindStep = { i -> store.remindFrom(id, mapOf("step" to i)) },
        run = store::runCommand,
        next = { card, indices -> store.next(card, indices) },
        nextNote = { card, indices, note -> store.next(card, indices, note) },
        todo = store::todo,
        archive = { store.archive(id) },
        openUrl = { url -> LinkOpening.open(this, url) },
        openBrowser = openBrowser,
        answer = store::answer,
        stackPick = { st, c, k, note, skip, done -> store.stackPick(id, st, c, k, note, skip, done) },
        stackUndo = { st, c, done -> store.stackUndo(id, st, c, done) },
        stackAsk = { st, c, text, i, done -> store.stackAsk(id, st, c, text, i, done) },
        stackFlush = { st, done -> store.stackFlush(id, st, done) },
        stackClose = { st -> store.stackClose(id, st) },
        stackToast = { text, undo -> store.toast.value = Store.Toast(text, undo = undo) },
        tick = { card, on -> store.cardTick(id, card, on) },
    )

    /** Ctrl shortcuts reach the screen before any text field (Ctrl+Enter is the reply box's own, Composer.kt). A plain
     *  key (PhoneKeys: J, E, 1…) goes to the screen first: a text field takes it as typing, and only a key nobody took
     *  is ours. */
    override fun dispatchKeyEvent(event: android.view.KeyEvent): Boolean {
        val down = event.action == android.view.KeyEvent.ACTION_DOWN && event.repeatCount == 0
        val press = if (down) PhoneKeys.pressOf(event.keyCode, event.isCtrlPressed, event.isShiftPressed, event.isAltPressed, event.isMetaPressed) else null
        if (down) {
            val k = Shortcuts.of(event.keyCode, event.isCtrlPressed, event.isShiftPressed, event.isAltPressed, event.isMetaPressed)
            if (k != null && onShortcut?.invoke(k) == true) return true
            // ⌘ keys work in a text field too; Send (Ctrl+Enter) stays the reply box's own.
            val id = press?.takeIf { it.startsWith("⌘") }?.let { PhoneKeys.match(it, typing = true) }
            if (id != null && id != "reply.send" && onPhoneKey?.invoke(id, 0) == true) return true
        }
        if (super.dispatchKeyEvent(event)) return true
        val id = press?.takeIf { !it.startsWith("⌘") }?.let { PhoneKeys.match(it, typing = false) } ?: return false
        return onPhoneKey?.invoke(id, press.toIntOrNull() ?: 0) == true
    }

    /** Android's keyboard shortcuts list (Meta+/), like holding ⌘ on the iPad: the web's keys (PhoneKeys), then the app's own. */
    override fun onProvideKeyboardShortcuts(data: MutableList<android.view.KeyboardShortcutGroup>, menu: android.view.Menu?, deviceId: Int) {
        super.onProvideKeyboardShortcuts(data, menu, deviceId)
        val keys = PhoneKeys.all.flatMap { k ->
            k.keys.mapNotNull { press -> PhoneKeys.helperKey(press)?.let { (code, mods) -> android.view.KeyboardShortcutInfo(if (k.id == "cards.pick") tr(k.label) + " " + press else tr(k.label), code, mods) } }
        }
        data.add(android.view.KeyboardShortcutGroup("Dreamshift", keys + Shortcuts.listed.map { (label, key, mods) -> android.view.KeyboardShortcutInfo(label, key, mods) }))
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(EXTRA_SID, store.currentServer.value)
        outState.putString(EXTRA_OPEN, subpage.value)
        outState.putString(EXTRA_TASK, store.openTask.value)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    override fun onStart() {
        super.onStart()
        store.start()
    }

    override fun onResume() {
        super.onResume()
        dev.taskdesk.mobile.secure.Auth.attach(this)
    }

    override fun onPause() {
        super.onPause()
        dev.taskdesk.mobile.secure.Auth.detach(this)
    }

    override fun onDestroy() {
        // The link hook holds this activity: a new one (a turn, a fold) sets its own in onCreate.
        if (LinkOpening.net === netHook) LinkOpening.net = null
        SmsConsent.detach(smsConsent)
        super.onDestroy()
    }

    override fun onStop() {
        super.onStop()
        store.stop()
    }

    /** A pairing link from the camera, a tap on a notification (its task), or text and files shared from another app. */
    private fun handle(intent: Intent?) {
        when (intent?.action) {
            Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE -> {
                val text = listOfNotNull(intent.getStringExtra(Intent.EXTRA_SUBJECT), intent.getStringExtra(Intent.EXTRA_TEXT)).joinToString("\n")
                val uris: List<Uri> = if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
                    @Suppress("DEPRECATION") intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty()
                } else {
                    @Suppress("DEPRECATION") listOfNotNull(intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
                }
                if (text.isNotBlank() || uris.isNotEmpty()) {
                    // The files' names now, while the share's read grant is surely there ("Share to…", chips, upload).
                    FileNames.remember(this, uris)
                    store.share(Store.Shared(text, uris))
                    if (store.pairing.value == null) Toast.makeText(this, tr("Connect this phone to your Dreamshift first."), Toast.LENGTH_LONG).show()
                }
                return
            }
        }
        // `dreamshift://` (the new name) is the same link as `taskdesk://`: every check below sees that form (DeepLink).
        val data = intent?.dataString?.let(DeepLink::canonical)
        // An old pairing link (taskdesk://pair, a pairing over Tailscale): says how to get a phone code instead.
        if (data != null && Pairing.isOldCode(data)) {
            if (store.pairing.value == null) store.joinError.value = Pairing.OLD_CODE
            else store.toast.value = Store.Toast(Pairing.OLD_CODE)
        } else if (data != null && data.startsWith("taskdesk://join")) {
            // An invite link from outside (a web page, another app, a preview) never pairs by itself: "Connect to
            // this Dreamshift?" names the server first (like the iPhone), so a link cannot switch the phone to another server.
            if (Pairing.offer(data) != null) linkOffer.value = data
            else {
                // Show the error in the pairing screen (or in-app ToastBar when already paired) instead of a system Toast,
                // which Android truncates after two lines (#1358).
                val msg = Pairing.joinLinkError(data)
                if (store.pairing.value == null) store.joinError.value = msg
                else store.toast.value = Store.Toast(msg)
            }
        }
        // `am start … --ez demo true --es open devices` (CI screenshots): the in-app demo, straight to Settings › Environments.
        if (intent?.getBooleanExtra("demoLists", false) == true) Demo.lists = true
        // `--es demoPwConnect bitwarden --ez demoPwGuide true` (CI screenshots): a Connect dialog with its Step by step.
        intent?.getStringExtra("demoPwConnect")?.let { dev.taskdesk.mobile.ui.ConnectGuideShot.manager = it }
        if (intent?.getBooleanExtra("demoPwGuide", false) == true) dev.taskdesk.mobile.ui.ConnectGuideShot.open = true
        // `--es demoLang de` (CI screenshots): the app in that language.
        intent?.getStringExtra("demoLang")?.let { I18n.set(this, it) }
        // `--ez demoRestart true` (CI screenshots): the task list while the server updates itself.
        if (intent?.getBooleanExtra("demoRestart", false) == true) RestartNotice.demo = true
        // `--ez demoSyncing true` / `--ez demoStaleList true` (CI screenshots): the task list's sync mark of a slow
        // update, or the line of an old list (from 3 hours ago) while it updates (ListStatus).
        if (intent?.getBooleanExtra("demoSyncing", false) == true) ListStatus.demo = ListStatus.Show.SYNC
        if (intent?.getBooleanExtra("demoStaleList", false) == true) {
            ListStatus.demo = ListStatus.Show.STALE
            ListStatus.demoListAt = System.currentTimeMillis() - 3 * 3_600_000L
        }
        if (intent?.getBooleanExtra("demo", false) == true && store.pairing.value == null) store.tryDemo()
        // A connector's sign-in page is done (server googlesignin.ts / oauthcallback: taskdesk://logins?connectorLogin=…&ok=1
        // or &error=…): bringing the app back closed the in-app tab; the Connectors page says how it went.
        // A share link (`taskdesk://netshare/<id>`, the older `taskdesk://share/<id>`): the page in the preview.
        // `taskdesk://share?id=…` (no id in the path) is the iPhone share extension's and not a share link.
        if (data != null && NetLinks.routeLink(data, NetLinks.NO_CTX) is NetLinks.Link.Share && !openNet(data)) {
            Toast.makeText(this, tr("Connect this phone to your Dreamshift first."), Toast.LENGTH_LONG).show()
        }
        if (data != null && data.startsWith("taskdesk://logins")) {
            val u = Uri.parse(data)
            store.loginReturn.value = Store.LoginReturn(u.getQueryParameter("connectorLogin") ?: tr("Connector"), u.getQueryParameter("ok") == "1", u.getQueryParameter("error"))
            subpage.value = "connectors"
            store.loadTeam()
        }
        val task = intent?.getStringExtra(EXTRA_TASK)?.takeIf { it.isNotBlank() }
        intent?.getStringExtra(EXTRA_BRAND)?.let { raw -> brandOverride.value = BrandRules.parseOverride(raw) }
        val page = intent?.getStringExtra(EXTRA_OPEN)
        val sid = intent?.getStringExtra(EXTRA_SID)
        if (sid != null && store.servers.value.none { it.id == sid }) return
        if (intent != null && (task != null || page == "vault" || page == "mac" || page == "todos")) {
            val action = intent.getStringExtra(EXTRA_ACTION)
            val typed = if (action == dev.taskdesk.mobile.push.NotificationActions.REPLY)
                androidx.core.app.RemoteInput.getResultsFromIntent(intent)?.getCharSequence(dev.taskdesk.mobile.push.NotificationActions.REPLY_TEXT)?.toString()?.trim() else null
            store.notificationTap.value = Store.NotificationTap(
                sid, task, page, grant = intent.getStringExtra(EXTRA_GRANT), action = action,
                ask = intent.getStringExtra(dev.taskdesk.mobile.push.NotificationActions.ASK),
                answer = intent.getStringExtra(dev.taskdesk.mobile.push.NotificationActions.TEXT), reply = typed,
            )
            return
        }
        if (sid != null && !store.switchServer(sid)) return
        when (page) {
            // An agent's text for the clipboard (push.ts `notifyClipboard`): Copy, or a tap on the notification.
            "clipboard" -> intent?.getStringExtra(EXTRA_CLIP)?.let { store.copyClip(it) }
            // Settings › Connectors (with Connect a service), e.g. for screenshots: `am start … --es open connectors`.
            "connectors" -> { store.setTab(Store.Tab.SETTINGS); subpage.value = "connectors" }
            "keys" -> { store.setTab(Store.Tab.SETTINGS); subpage.value = "keys" }
            "computer" -> { store.setTab(Store.Tab.SETTINGS); subpage.value = "mac" }
            "passwords" -> { store.setTab(Store.Tab.SETTINGS); subpage.value = "vault" }
            // Settings › Environments (the map; for screenshots too). The old pages Network, Updates and system and the
            // phone app's page land here too (their blocks are on Environments now).
            "devices", "places", "network", "general", "server", "phone" -> { store.setTab(Store.Tab.SETTINGS); subpage.value = "devices" }
            // Any other page of Settings by its spec id (an old one opens where its rows are now, SettingsTree.moved).
            else -> page?.takeIf { id -> id == SettingsTree.profile.id || SettingsTree.pages.containsKey(SettingsTree.moved[id] ?: id) }?.let { id ->
                store.setTab(Store.Tab.SETTINGS); dev.taskdesk.mobile.ui.SettingsNav.page = id
            }
        }
    }

    /**
     * A link of the server (NetLinks.kt) opens in the app: a share link or a task's files in the preview, a page on
     * another port of the server (Dreamshift network) in the preview, which shares the port first; any other page of the
     * server says where it opens. False for any other link (it opens as before) and without a real pairing.
     */
    private fun openNet(url: String): Boolean {
        val p = store.pairing.value ?: return false
        if (p.isDemo) return false
        when (val r = NetLinks.routeLink(url, NetLinks.ctxOf(p))) {
            is NetLinks.Link.Share -> netPreview.value = dev.taskdesk.mobile.api.TaskItem.PreviewRef(NetLinks.shareLink(r.id, r.path), at = System.currentTimeMillis().toDouble())
            is NetLinks.Link.LocalBrowser -> netPreview.value = dev.taskdesk.mobile.api.TaskItem.PreviewRef(r.path, at = System.currentTimeMillis().toDouble())
            is NetLinks.Link.Port -> netPreview.value = dev.taskdesk.mobile.api.TaskItem.PreviewRef(url.trim(), at = System.currentTimeMillis().toDouble())
            is NetLinks.Link.Server -> store.toast.value = Store.Toast(tr(NetLinks.SERVER_NOTE))
            NetLinks.Link.Web -> return false
        }
        return true
    }

    private fun askForNotifications() {
        if (!DreamshiftApp.pushBuilt || Build.VERSION.SDK_INT < 33) return
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
    }
}

/** A tab of the bottom bar (narrow) or the rail (wide); `badge`: the count of tasks that need me. */
private class NavTab(val label: String, val icon: ImageVector, val selected: Boolean, val badge: () -> Int = { 0 }, val alert: () -> Boolean = { false }, val go: () -> Unit) {
    /** The badge reads its count here (a lambda over the list's State): a new count redraws this badge, not the root. */
    @Composable fun Icon() = BadgedBox(badge = { val n = badge(); if (alert()) Badge { Text("!") } else if (n > 0) Badge { Text("$n") } }) { Icon(icon, null, modifier = Modifier.size(IconSize.bar)) }
}

/** Keep the editor in place while the person decides. Only a successful visit can dismiss it. */
@Composable
private fun NotificationDestination(store: Store, editing: Boolean, onOpen: (String?) -> Unit) {
    val pending by store.notificationTap.collectAsStateWithLifecycle()
    val tap = pending ?: return
    fun cancel() { store.notificationTap.compareAndSet(tap, null) }
    fun visit() { if (store.openNotification(tap)) onOpen(tap.page) }
    if (editing) {
        androidx.compose.material3.AlertDialog(
            onDismissRequest = ::cancel,
            title = { Text(tr("Open notification?")) },
            text = { Text(tr("You may lose unsaved changes if you leave this screen.")) },
            confirmButton = { TextButton(onClick = ::visit) { Text(tr("Open")) } },
            dismissButton = { TextButton(onClick = ::cancel) { Text(tr("Cancel")) } },
        )
    } else LaunchedEffect(tap) { visit() }
}

/** What just happened, for 6 s, with Undo (where the action has one) and Next task (the oldest in Needs you). */
@Composable
private fun ToastBar(t: Store.Toast, modifier: Modifier, bottomBar: Boolean = false, onNext: (String) -> Unit, onDone: () -> Unit) {
    val p = LocalPalette.current
    LaunchedEffect(t.at) { delay(6_000); onDone() }
    Row(
        modifier.navigationBarsPadding().padding(start = 16.dp, end = 16.dp, bottom = Wide.toastBottomDp(bottomBar).dp).fillMaxWidth()
            .heightIn(min = 52.dp).background(p.ink, RoundedCornerShape(12.dp)).padding(start = 16.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(t.text, color = p.onInk, modifier = Modifier.weight(1f))
        val undo = t.undo
        if (undo != null) {
            val ctx = androidx.compose.ui.platform.LocalContext.current
            TextButton(onClick = { KeyHints.tapped(ctx, "undo"); undo(); onDone() }) { Text(tr("Undo"), color = p.onInk) }
        }
        val next = t.next
        if (next != null) {
            TextButton(onClick = { onNext(next) }) { Text(tr("Next chat"), color = p.onInk) }
        }
    }
}

@Composable
private fun PairOfferDialog(link: String?, onDismiss: () -> Unit, onConnect: (String) -> Unit) {
    if (link == null) return
    androidx.compose.material3.AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(tr("Connect to this Dreamshift?")) },
        text = { Text(tr("Dreamshift at {address}. Connect only to your own Dreamshift or your team's server.", "address" to (Pairing.offer(link) ?: ""))) },
        confirmButton = { TextButton(onClick = { onConnect(link) }) { Text(tr("Connect")) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text(tr("Cancel")) } },
    )
}

@Composable
private fun NotStartedDialog(info: Store.NotStarted?, onDismiss: () -> Unit, onOpenNew: () -> Unit) {
    if (info == null) return
    androidx.compose.material3.AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(tr("Not started")) },
        text = { Text(info.why) },
        confirmButton = { TextButton(onClick = onOpenNew) { Text(tr("Open New chat")) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text(tr("Later")) } },
    )
}
