package dev.taskdesk.mobile.setup

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import dev.taskdesk.mobile.api.Api
import dev.taskdesk.mobile.api.ApiException
import dev.taskdesk.mobile.BotRules
import dev.taskdesk.mobile.tr
import dev.taskdesk.mobile.ui.BotAvatarState
import dev.taskdesk.mobile.ui.BotFace
import dev.taskdesk.mobile.ui.LocalPalette
import dev.taskdesk.mobile.api.CatalogEntry
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import dev.taskdesk.mobile.ui.SkeletonRows
import dev.taskdesk.mobile.ui.ShimmerText

/** The server's welcome tour from the phone (GET/POST /api/onboarding, server/routes/setup.ts). */
object Onboarding {
    /** The tour steps the phone registers: P1 answers hello and use, then P2 model, P3 github, P7 intro (rule setup-parity). */
    val STEPS = listOf("hello", "use", "model", "github", "intro")

    fun parse(text: String): JsonObject = Json.parseToJsonElement(text) as JsonObject

    /** The tour is not finished yet: the phone shows it once per launch after the pairing. */
    suspend fun unfinished(api: Api): Boolean = !parse(api.call("/api/onboarding")).bool("finished")

    /** The developer view as it is now: the person's own switch, else on once a task ran in a git folder (the web's
     *  features.ts, FeatureSwitch on Settings › App). */
    suspend fun developerOn(api: Api): Boolean {
        val s = parse(api.call("/api/settings/personal"))
        val own = ((s["features"] as? JsonObject)?.get("developer") as? JsonPrimitive)?.content
        return if (own == "true" || own == "false") own == "true" else (s["gitSeen"] as? JsonPrimitive)?.content == "true"
    }

    /** The wizard's screen for a tour step (`use` is part of P1, `hello`). */
    fun screenOf(step: String?): String? = when {
        step == "use" -> "hello"
        SetupFlow.isScreen(step) -> step
        else -> null
    }
}

/**
 * The setup wizard after the join (docs/phone-setup.md "After the join"): P1 the name and the use, P2 the AI account
 * (required on a server), P3 GitHub (only when Coding), P7 the launch screen, driven by [SetupFlow] on a server
 * ([SetupFlow.PHONE] with `onServer`), Back through its history. The server's tour (`/api/onboarding`) keeps each step;
 * a step done elsewhere moves the start on, and a tour finished elsewhere closes this screen.
 * `onFinish(task)`: the setup task's id (Start setup with my agent), or null (Look around first).
 * `replay`: opened again by the person (Settings › App › Welcome tour): a finished tour starts over at P1 with today's
 * name and developer view instead of closing at once.
 */
@Composable
fun OnboardingScreen(api: Api, shared: Boolean, adds: Boolean, replay: Boolean = false, onFinish: (String?) -> Unit) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    val ctx = SetupFlow.PHONE.copy(onServer = true)
    var saved by rememberSaveable { mutableStateOf(SetupFlow.encode(SetupFlow.begin(ctx))) }
    val flow = SetupFlow.decode(saved) ?: SetupFlow.begin(ctx)
    fun set(f: SetupFlow.Flow) { saved = SetupFlow.encode(f) }
    var view by remember { mutableStateOf<JsonObject?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var adding by rememberSaveable { mutableStateOf<String?>(null) }
    var started by rememberSaveable { mutableStateOf(false) }
    var name by rememberSaveable { mutableStateOf<String?>(null) }
    // A replay's ticks start as they are now, so going through it changes nothing by itself (an untouched box would
    // turn the developer view off).
    var devNow by rememberSaveable { mutableStateOf(false) }

    suspend fun send(body: Map<String, Any?>): JsonObject = Onboarding.parse(api.call("/api/onboarding", "POST", body)).also { view = it }
    fun mark(step: String, action: String, value: Any? = null) {
        scope.launch { runCatching { send(buildMap { put("step", step); put("action", action); if (value != null) put("value", value) }) }.onFailure { error = it.message } }
    }
    fun finish(then: String) {
        busy = true; error = null
        scope.launch {
            runCatching { send(mapOf("action" to "finish", "then" to then)) }
                .onSuccess { v -> onFinish(if (then == "agent") v.str("task").ifEmpty { null } else null) }
                .onFailure { error = it.message }
            busy = false
        }
    }
    fun forward(patch: SetupFlow.Answers = SetupFlow.Answers()) = set(SetupFlow.forward(SetupFlow.decode(saved) ?: flow, ctx, patch).flow)

    // Register the phone's steps; on the first answer, start on the server's first open step.
    fun register() {
        error = null
        scope.launch {
            runCatching { send(mapOf("action" to "steps", "steps" to Onboarding.STEPS)) }
                .onSuccess { v ->
                    if (v.bool("finished") && replay) {
                        if (!started) {
                            started = true
                            devNow = runCatching { Onboarding.developerOn(api) }.getOrDefault(false)
                            set(SetupFlow.jump(SetupFlow.begin(ctx), "hello", commit = true))
                        }
                        return@onSuccess
                    }
                    if (v.bool("finished")) { onFinish(v.str("task").takeIf { v.str("then") == "agent" && it.isNotEmpty() }); return@onSuccess }
                    if (!started) {
                        started = true
                        val f = SetupFlow.decode(saved) ?: flow
                        val target = Onboarding.screenOf(v.str("current").ifEmpty { null }) ?: "intro"
                        val dev = v.objs("steps").firstOrNull { it.str("id") == "use" }?.obj("value")?.bool("dev") == true
                        // P1 done elsewhere (its use answer says whether GitHub shows): on to the first open step.
                        if (target != f.at) set(SetupFlow.jump(f.copy(answers = f.answers.copy(dev = dev)), target))
                    }
                }
                .onFailure { error = it.message }
        }
    }
    LaunchedEffect(Unit) { register() }
    // Every 3 s: a tour an agent or another device finished closes here too (not a replay: that tour is finished).
    LaunchedEffect(Unit) {
        while (!replay) {
            delay(3_000)
            val v = runCatching { Onboarding.parse(api.call("/api/onboarding")) }.getOrNull() ?: continue
            if (v.bool("finished")) { onFinish(v.str("task").takeIf { v.str("then") == "agent" && it.isNotEmpty() }); return@LaunchedEffect }
        }
    }

    adding?.let { key ->
        BackHandler { adding = null }
        dev.taskdesk.mobile.ui.AddAccountScreen(api, shared = shared, adds = adds, connectorsByDefault = true, initialKey = key, onChanged = {}, onBack = { adding = null })
        return
    }
    val canBack = SetupFlow.canBack(flow)
    BackHandler(enabled = canBack) { set(SetupFlow.back(flow)) }
    // A replay closes with Back on its first screen, as any page opened from Settings.
    BackHandler(enabled = replay && !canBack) { onFinish(null) }
    val first = name?.trim()?.takeIf { it.isNotEmpty() }
        ?: view?.objs("steps")?.firstOrNull { it.str("id") == "hello" }?.let { (it["value"] as? JsonPrimitive)?.content }?.trim()?.takeIf { it.isNotEmpty() }
        ?: view?.str("firstName")?.takeIf { it.isNotEmpty() }

    if (!replay && view?.bool("cloudWelcome") == true) {
        Column(
            Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            BotFace(face = BotRules.DEFAULT_FACE, state = BotAvatarState.WORKING, size = 104.dp)
            Text(tr("Welcome to Dreamshift Cloud"), style = MaterialTheme.typography.headlineSmall, color = p.ink, textAlign = TextAlign.Center)
            Text(tr("Give your AI agents a task and they’ll keep working on your private server, even when you close the app."), color = p.inkMuted, textAlign = TextAlign.Center)
            Primary(tr("Continue"), busy = busy) {
                busy = true
                error = null
                scope.launch {
                    runCatching { send(mapOf("action" to "welcome")) }.onFailure { error = it.message }
                    busy = false
                }
            }
            error?.let { Text(it, color = p.danger) }
        }
        return
    }

    Column(Modifier.fillMaxSize().background(p.bg).safeDrawingPadding()) {
        WizardHeaderBar(
            states = SetupFlow.phaseStates(flow, ctx),
            onBack = if (canBack) ({ set(SetupFlow.back(flow)) }) else null,
            onClose = if (replay) ({ onFinish(null) }) else null,
        )
        Column(
            Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 18.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            if (view == null && !started) {
                if (error == null) SkeletonRows(3)
                else {
                    Text(error.orEmpty(), color = p.danger)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = { register() }) { Text(tr("Try again")) }
                        TextButton(onClick = { onFinish(null) }) { Text(tr("Look around first")) }
                    }
                }
                return@Column
            }
            val mascotSay = when (flow.at) {
                "hello" -> tr("Now a bit about you.")
                "model" -> tr("Now the brain your agents think with.")
                "github" -> tr("Optional: GitHub lets agents file issues and code for you.")
                else -> null
            }
            mascotSay?.let { WizardMascot(it) }
            when (flow.at) {
                "hello" -> HelloScreen(first.orEmpty(), everydayAt = replay, devAt = devNow) { typed, everyday, dev ->
                    name = typed.trim()
                    if (typed.isNotBlank()) mark("hello", "done", typed.trim()) else mark("hello", "skip")
                    if (everyday || dev) mark("use", "done", mapOf("everyday" to everyday, "dev" to dev)) else mark("use", "skip")
                    forward(SetupFlow.Answers(dev = dev))
                }
                "model" -> ModelScreen(api, onAdd = { adding = it }) { done ->
                    scope.launch {
                        runCatching { send(mapOf("step" to "model", "action" to "done")) }
                            .onSuccess { done(null); forward() }
                            .onFailure { e -> done(if (e is ApiException && e.code == 409) tr("No AI account is connected yet. Connect one first.") else e.message) }
                    }
                }
                "github" -> GithubScreen(api, onDone = { mark("github", "done"); forward() }, onSkip = { mark("github", "skip"); forward() })
                else -> IntroScreen(first, busy, onStart = { finish("agent") }, onLater = { finish("none") })
            }
            error?.let { Text(it, color = p.danger) }
        }
    }
}

/** P1: the first name and what Dreamshift is for (neither ticked at first, as on the desktop). */
@Composable
private fun HelloScreen(known: String, everydayAt: Boolean = false, devAt: Boolean = false, onNext: (String, Boolean, Boolean) -> Unit) {
    val p = LocalPalette.current
    var typed by rememberSaveable { mutableStateOf(known) }
    var everyday by rememberSaveable { mutableStateOf(everydayAt) }
    var dev by rememberSaveable(devAt) { mutableStateOf(devAt) }
    WizardTitle(tr(SetupFlow.screen("hello").title))
    OutlinedTextField(
        value = typed,
        onValueChange = { typed = it.take(40) },
        singleLine = true,
        label = { Text(tr("First name")) },
        shape = RoundedCornerShape(10.dp),
        modifier = Modifier.fillMaxWidth(),
    )
    Text(tr("What will you use Dreamshift for? Pick one or both."), color = p.ink, fontWeight = FontWeight.SemiBold)
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Tick(everyday, tr("Everyday work"), tr("Email, documents, research, websites."), monogram = "Aa") { everyday = it } // i18n-ignore: monogram
        Tick(dev, tr("Coding"), tr("Agents work in your GitHub repositories. Turns on the developer view."), monogram = "</>") { dev = it } // i18n-ignore: symbol
    }
    Primary(tr("Continue")) { onNext(typed, everyday, dev) }
}

@Composable
private fun Tick(on: Boolean, title: String, about: String, monogram: String? = null, onChange: (Boolean) -> Unit) {
    val p = LocalPalette.current
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = p.surface,
        border = BorderStroke(if (on) 1.5.dp else 1.dp, if (on) p.ink else p.line),
        modifier = Modifier.fillMaxWidth().toggleable(value = on, role = Role.Checkbox, onValueChange = onChange),
    ) {
        Row(
            Modifier.padding(14.dp),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (monogram != null) {
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(RoundedCornerShape(9.dp))
                        .background(if (on) p.ink.copy(alpha = 0.08f) else p.bubble),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(monogram, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold, color = p.ink)
                }
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(title, color = p.ink, fontWeight = FontWeight.SemiBold)
                Text(about, color = p.inkMuted, style = MaterialTheme.typography.bodySmall)
            }
            Box(
                modifier = Modifier
                    .padding(top = 1.dp)
                    .size(20.dp)
                    .clip(RoundedCornerShape(5.5.dp))
                    .background(if (on) p.ink else Color.Transparent)
                    .border(1.5.dp, if (on) p.ink else p.line, RoundedCornerShape(5.5.dp)),
                contentAlignment = Alignment.Center,
            ) {
                if (on) {
                    Icon(Icons.Filled.Check, contentDescription = null, tint = p.onInk, modifier = Modifier.size(dev.taskdesk.mobile.ui.IconSize.inline))
                }
            }
        }
    }
}

/**
 * P2: the AI account, required on a server (no Skip), from the provider catalog (TourModel, the same groups as the web's
 * tour): "With your plan", "Pay per use or on this server" and "More agents". Every pick opens Settings › AI
 * providers' add flow on that entry; this screen goes on once a model is connected: it checks every few seconds.
 */
@Composable
private fun ModelScreen(api: Api, onAdd: (String) -> Unit, onContinue: ((String?) -> Unit) -> Unit) {
    val p = LocalPalette.current
    var pick by rememberSaveable { mutableStateOf("claude") }
    var ready by remember { mutableStateOf(false) }
    var sending by remember { mutableStateOf(false) }
    var note by remember { mutableStateOf<String?>(null) }
    var catalog by remember { mutableStateOf<List<CatalogEntry>?>(null) }
    var agentsOpen by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        catalog = runCatching { api.providerCatalog().entries }.getOrNull()?.takeIf { it.isNotEmpty() } ?: TourModel.FALLBACK
    }
    LaunchedEffect(Unit) {
        while (true) {
            val providers = runCatching { api.providers() }.getOrNull()
            val accounts = runCatching { api.accounts() }.getOrNull()
            ready = providers.orEmpty().any { it.ready } || accounts.orEmpty().isNotEmpty()
            delay(3_000)
        }
    }
    WizardTitle(
        if (ready) tr("Your AI account is connected") else tr(SetupFlow.screen("model").title),
        if (ready) null else tr("Use a plan you already pay for. You can add more later in Settings › AI providers."),
    )
    if (ready) {
        note?.let { Text(it, color = p.danger) }
        Primary(tr("Continue"), busy = sending) {
            sending = true; note = null
            onContinue { err -> sending = false; note = err }
        }
        return
    }
    val entries = catalog
    if (entries == null) {
        SkeletonRows(4)
        return
    }
    val groups = TourModel.choices(entries)
    val chosen = entries.firstOrNull { it.entryId == pick } ?: entries.first()
    @Composable
    fun row(e: CatalogEntry) = Choice(
        on = pick == e.entryId,
        title = e.label,
        sub = tr(e.short ?: e.hint).takeIf { it.isNotEmpty() },
        badge = if (e.kind == "claude") tr("Recommended") else null,
        logoKey = TourModel.logoKey(e),
    ) { pick = e.entryId }
    @Composable
    fun group(title: String, list: List<CatalogEntry>) {
        Text(title.uppercase(), style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = p.inkMuted, modifier = Modifier.padding(top = 4.dp))
        list.forEach { row(it) }
    }
    Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        group(tr("With your plan"), groups.plan)
        if (groups.pay.isNotEmpty()) group(tr("Pay per use or on this server"), groups.pay)
        if (groups.agentCount > 0) {
            Row(
                Modifier.toggleable(value = agentsOpen, role = Role.Button, onValueChange = { agentsOpen = it }).padding(top = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(if (agentsOpen) Icons.Filled.KeyboardArrowDown else Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = p.ink, modifier = Modifier.size(dev.taskdesk.mobile.ui.IconSize.inline))
                Text(tr("More agents ({n})", "n" to groups.agentCount), color = p.ink, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodyMedium)
            }
            if (agentsOpen) groups.agents.forEach { part ->
                Text(if (part.open) tr("Open source") else part.vendors.joinToString(" · "), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
                part.entries.forEach { row(it) }
            }
        }
    }
    val go = when (val g = TourModel.go(chosen.kind, chosen.agent, chosen.label)) {
        TourModel.Go.Continue -> tr("Continue")
        is TourModel.Go.Signin -> when (chosen.kind) {
            "claude" -> tr("Sign in with Claude")
            "codex" -> tr("Sign in with ChatGPT")
            "antigravity" -> tr("Sign in with Google")
            else -> tr("Sign in with {name}", "name" to g.name)
        }
    }
    Primary(go) { onAdd(chosen.entryId) }
}

/** P3: GitHub by device code (POST /api/github/login, then GET /api/github/login/<id> for the one-time code). */
@Composable
private fun GithubScreen(api: Api, onDone: () -> Unit, onSkip: () -> Unit) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    val ctx = LocalContext.current
    val clip = LocalClipboardManager.current
    var terminal by remember { mutableStateOf<String?>(null) }
    var code by remember { mutableStateOf("") }
    var url by remember { mutableStateOf("") }
    var signedIn by remember { mutableStateOf(false) }
    var installUrl by remember { mutableStateOf("") }
    var note by remember { mutableStateOf<String?>(null) }
    var starting by remember { mutableStateOf(false) }

    suspend fun readApp() {
        runCatching { Onboarding.parse(api.call("/api/github/app")) }.onSuccess { installUrl = it.str("installUrl"); if (it.bool("signedIn")) signedIn = true }
    }
    LaunchedEffect(Unit) { readApp() }
    LaunchedEffect(terminal) {
        val id = terminal ?: return@LaunchedEffect
        while (true) {
            val r = runCatching { Onboarding.parse(api.call("/api/github/login/" + java.net.URLEncoder.encode(id, "UTF-8"))) }.getOrNull()
            if (r != null) {
                code = r.str("code"); url = r.str("url")
                if (r.bool("done")) {
                    terminal = null
                    if (r.bool("ok")) { signedIn = true; readApp() } else note = tr("The sign-in did not finish. Try again.")
                    return@LaunchedEffect
                }
            }
            delay(2_000)
        }
    }

    WizardTitle(
        if (signedIn) tr("GitHub is connected") else tr(SetupFlow.screen("github").title),
        tr("Agents report bugs as issues for you, and code only in the repositories you pick. You can do it later too: it stays on the setup checklist."),
    )
    when {
        signedIn -> {
            if (installUrl.isNotEmpty()) TextButton(onClick = { openUrl(ctx, installUrl) }) { Text(tr("Pick repositories")) }
            Primary(tr("Continue"), onClick = onDone)
        }
        terminal != null -> {
            if (code.isEmpty()) Busy(tr("Starting…"))
            else {
                Text(tr("Type this code on GitHub:"), color = p.inkMuted)
                Text(code, style = MaterialTheme.typography.headlineMedium.copy(fontFamily = FontFamily.Monospace, fontSize = 32.sp), color = p.ink)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = { clip.setText(AnnotatedString(code)) }) { Text(tr("Copy")) }
                    Button(onClick = { openUrl(ctx, url.ifEmpty { "https://github.com/login/device" }) }) { Text(tr("Open github.com/login/device")) }
                }
                Text(tr("Finish signing in on GitHub. Dreamshift continues automatically."), style = MaterialTheme.typography.bodySmall, color = p.inkMuted)
            }
            TextButton(onClick = onSkip, modifier = Modifier.fillMaxWidth()) { Text(tr("Skip for now")) }
        }
        else -> {
            note?.let { Text(it, color = p.danger) }
            Primary(tr("Sign in to GitHub"), busy = starting) {
                starting = true; note = null
                scope.launch {
                    runCatching { Onboarding.parse(api.call("/api/github/login", "POST", mapOf("star" to false))) }
                        .onSuccess { terminal = it.str("terminalId").ifEmpty { null }; code = ""; if (terminal == null) note = tr("The sign-in did not finish. Try again.") }
                        .onFailure { note = it.message }
                    starting = false
                }
            }
            TextButton(onClick = onSkip, modifier = Modifier.fillMaxWidth()) { Text(tr("Skip for now")) }
        }
    }
}

private val SETUP_TOPICS = listOf("GitHub", "Your apps", "Where agents run", "Phone app", "Your preferences") // i18n-ignore: translated where it shows

/** P7: the launch screen (matches Desktop's Ready in web/Onboarding.tsx). Start setup with my agent opens the setup chat; Look around first closes the tour. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun IntroScreen(first: String?, busy: Boolean, onStart: () -> Unit, onLater: () -> Unit) {
    val p = LocalPalette.current
    // design-lint: allow official Dreamshift corona pulse ring (#F56E1E)
    val corona = Color(0xFFF56E1E)
    var said by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        delay(900)
        said = true
    }
    val transition = rememberInfiniteTransition(label = "readyRing") // i18n-ignore: animation label
    val ringProgress by transition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(2200), RepeatMode.Restart),
        label = "ring", // i18n-ignore: animation label
    )
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Box(Modifier.size(74.dp), contentAlignment = Alignment.Center) {
            Box(
                modifier = Modifier
                    .size(68.dp)
                    .graphicsLayer {
                        val s = 0.9f + ringProgress * 0.65f
                        scaleX = s
                        scaleY = s
                        alpha = (1f - ringProgress) * 0.44f
                    }
                    .clip(CircleShape)
                    .border(1.5.dp, corona, CircleShape),
            )
            BotFace(face = BotRules.DEFAULT_FACE, state = BotAvatarState.WORKING, size = 64.dp)
        }
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = p.surface,
            border = BorderStroke(1.dp, p.line),
        ) {
            if (said) {
                val greeting = if (first != null) tr("Hi {name}, I’ll set up the rest with you.", "name" to first) else tr("Hi, I’ll set up the rest with you.")
                Text(greeting, style = MaterialTheme.typography.bodyMedium, color = p.ink, modifier = Modifier.padding(horizontal = 14.dp, vertical = 9.dp))
            } else {
                Row(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                    repeat(3) { Box(Modifier.size(6.dp).clip(CircleShape).background(p.inkFaint)) }
                }
            }
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            SETUP_TOPICS.forEach { topic ->
                Surface(shape = CircleShape, color = p.bubble) {
                    Text(tr(topic), style = MaterialTheme.typography.labelSmall, color = p.inkMuted, modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp))
                }
            }
        }
    }
    Text(
        text = tr("You’re ready").uppercase(),
        style = MaterialTheme.typography.labelSmall,
        fontWeight = FontWeight.SemiBold,
        letterSpacing = 0.06.em,
        color = p.inkFaint,
    )
    WizardTitle(
        if (first != null) tr("Nice work, {name}. Now let’s make Dreamshift yours.", "name" to first) else tr("Nice work. Now let’s make Dreamshift yours."),
        tr("Finish setting up and customizing Dreamshift with your agent, in a chat: it asks what you work on and walks you through each step. Every step can be skipped."),
    )
    Primary(tr(SetupFlow.screen("intro").primary), busy = busy, onClick = onStart)
    SecondaryButton(tr("Look around first"), enabled = !busy, onClick = onLater)
}
