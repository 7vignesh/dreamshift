package dev.taskdesk.mobile.setup

import android.Manifest
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import dev.taskdesk.mobile.BotRules
import dev.taskdesk.mobile.R
import dev.taskdesk.mobile.tr
import dev.taskdesk.mobile.ui.BotAvatarState
import dev.taskdesk.mobile.ui.BotFace
import dev.taskdesk.mobile.ui.Dot
import dev.taskdesk.mobile.ui.DotTone
import dev.taskdesk.mobile.ui.PartSize
import dev.taskdesk.mobile.ui.StatusKind
import dev.taskdesk.mobile.ui.StatusMark
import dev.taskdesk.mobile.ui.IconLabel
import dev.taskdesk.mobile.ui.NumberedStep
import dev.taskdesk.mobile.ui.LocalPalette
import dev.taskdesk.mobile.ui.QrScanner
import dev.taskdesk.mobile.ui.cameraAllowed
import dev.taskdesk.mobile.ui.hasCamera
import dev.taskdesk.mobile.ui.openPrivacy
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.TimeZone
import dev.taskdesk.mobile.ui.busy
import dev.taskdesk.mobile.ui.EclipseMark
import dev.taskdesk.mobile.ui.ShimmerText

/** S2: the hosting companies Dreamshift rents a server at (electron/cloudcreate.cjs), with one line each (web/ServerWizard.tsx HOSTS). */
private class Host(val id: String, val name: String, val note: String)

private val HOSTS = listOf(
    Host("hetzner", "Hetzner", "Lowest price in Europe. Data centers in Germany and Finland, the US and Singapore."), // i18n-ignore: translated where it shows
    Host("digitalocean", "DigitalOcean", "Simple key setup. Data centers in North America, Europe, Asia and Australia."), // i18n-ignore: translated where it shows
    Host("vultr", "Vultr", "Data centers worldwide."), // i18n-ignore: translated where it shows
    Host("linode", "Akamai (Linode)", "Data centers worldwide."), // i18n-ignore: translated where it shows
)

/** S3: where the API key is made, per hosting company (the company's own menu words, quoted). */
private val KEY_STEPS = mapOf(
    "hetzner" to listOf("Open a project (or create one), then go to Security › API tokens.", "Click “Generate API token”, pick “Read & Write”, and copy it."), // i18n-ignore: translated where it shows
    "digitalocean" to listOf("Go to API › Tokens and click “Generate New Token”.", "Give it full access and copy it."), // i18n-ignore: translated where it shows
    "vultr" to listOf("Go to Account › API and click “Enable API”.", "Under Access Control, allow “Any IPv4” (your phone’s IP address changes with its network), then copy the key."), // i18n-ignore: translated where it shows
    "linode" to listOf("Go to your profile › API Tokens and click “Create a Personal Access Token”.", "Set “Linodes” to Read/Write, then copy the token."), // i18n-ignore: translated where it shows
    "hostinger" to listOf("Go to your profile › API and click “New token”.", "Copy the token."), // i18n-ignore: translated where it shows
)
private const val KEY_STEP_ANY = "Make an API key with permission to create servers, and copy it." // i18n-ignore: translated where it shows

/** S4: the three sizes in plain words (web/ServerWizard.tsx TIER). */
private val TIER = mapOf(
    "small" to Triple("Small", "2 CPUs, 4 GB", "Fine to try it out."), // i18n-ignore: translated where it shows
    "rec" to Triple("Recommended", "4 CPUs, 8 GB", "Fits one person with several agents at once."), // i18n-ignore: translated where it shows
    "team" to Triple("Team", "8 CPUs, 16 GB", "For a team."), // i18n-ignore: translated where it shows
)

/** S1's lede (a key with dollar signs, kept out of a string template). */
private const val RENT_LEDE = "Dreamshift rents a small server for you at a hosting company. It costs about \$10 to \$50 a month, depending on the company and size, and you pay them directly. Your agents keep working while this computer is off, and you can answer them from your phone." // i18n-ignore: translated where it shows

/** The watch's phases after which nothing more comes (setupclaim.cjs). */
private val ENDED = setOf("joined", "gone", "tampered", "expired", "noreport")

/**
 * The setup wizard before the phone has a server (docs/phone-setup.md "The same wizard as the desktop app"): S1 where,
 * S2 the hosting company, S3 its API key, S4 the plan, S6 another company, S7 its steps, S8 one command, S9 a coding
 * agent, S5 the install live and J1 the invite link, driven by [SetupFlow] with [SetupFlow.PHONE], with the desktop
 * app's words (web/ServerWizard.tsx). Renting and the watch run in [PhoneSetup]. `onPair`: a pasted or scanned code
 * (Store.pair; false when it is none); `onConnect(code, done)`: the new server's join code, `done(true)` once paired.
 */
@Composable
fun ServerWizard(joining: Boolean, joinError: String?, onPair: (String) -> Boolean, onConnect: (String, (Boolean) -> Unit) -> Unit, onDemo: () -> Unit) {
    val ctx = SetupFlow.PHONE
    var saved by rememberSaveable { mutableStateOf(SetupFlow.encode(SetupFlow.begin(ctx))) }
    val flow = SetupFlow.decode(saved) ?: SetupFlow.begin(ctx)
    fun set(f: SetupFlow.Flow) { saved = SetupFlow.encode(f) }
    fun go(patch: SetupFlow.Answers = SetupFlow.Answers()) { set(SetupFlow.forward(SetupFlow.decode(saved) ?: flow, ctx, patch).flow) }
    fun jump(to: String, commit: Boolean = false) { set(SetupFlow.jump(SetupFlow.decode(saved) ?: flow, to, commit)) }

    val model by PhoneSetup.model.collectAsState()
    val watch by PhoneSetup.watch.collectAsState()
    val end by PhoneSetup.end.collectAsState()
    val ask by PhoneSetup.join.collectAsState()
    val texts by PhoneSetup.texts.collectAsState()
    val pageError by PhoneSetup.error.collectAsState()
    val watching by PhoneSetup.watching.collectAsState()
    val at = flow.at

    // A setup that already runs (the app was closed): straight to its progress, once.
    var resumed by rememberSaveable { mutableStateOf(false) }
    val creating = model?.let { it.bool("creating") || it.str("step") == "creating" } == true
    LaunchedEffect(watching, creating, at) {
        if (resumed || at != "where") return@LaunchedEffect
        if (creating) { resumed = true; jump("progress", commit = true) } else if (watching) { resumed = true; jump("progress") }
    }
    // A code from the camera app or a link: the invite screen; the new server's join offer: its progress.
    LaunchedEffect(joining, joinError) { if ((joining || joinError != null) && at != "invite" && at != "progress") jump("invite") }
    LaunchedEffect(ask) { if (ask != null && at != "progress") jump("progress") }
    // A server Dreamshift created (Create my server) joins without asking: the person picked it and paid for it, and a
    // Not now there would leave a server nobody reaches. On its own once; after a failure the button connects. A setup
    // from a link or by hand still asks.
    var autoJoined by rememberSaveable { mutableStateOf(false) }
    var autoConnecting by remember { mutableStateOf(false) }
    LaunchedEffect(ask) {
        val a = ask ?: return@LaunchedEffect
        if (!a.auto || autoConnecting || (autoJoined && !a.fromButton)) return@LaunchedEffect
        autoJoined = true
        autoConnecting = true
        onConnect(a.code) { ok -> autoConnecting = false; if (ok) PhoneSetup.forget(joined = true) else PhoneSetup.dismissJoin() }
    }

    // S6–S9 need the watcher started (one token for all of them); never on the rent path.
    val needsSetup = at == "host-other" || at == "manual" || at == "command" || at == "agent"
    LaunchedEffect(needsSetup) { if (needsSetup) PhoneSetup.startSetup() }
    // Once the server reports its first step, S7, S8 and S9 go on to the progress by themselves.
    val reported = watch?.let { it.str("phase").isNotEmpty() && it.str("phase") != "waiting" } == true
    var autoOn by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(at, reported) {
        // Once only: Back from the progress stays on the screen before it.
        if (reported && !autoOn && (at == "manual" || at == "command" || at == "agent")) autoOn = true
        else return@LaunchedEffect
        go(if (at == "manual") SetupFlow.Answers(useKey = false) else SetupFlow.Answers())
    }

    val who = SetupFlow.company(flow)
    val providers = texts?.objs("providers").orEmpty()
    val prov = providers.firstOrNull { it.str("id") == who }
    val companyName = HOSTS.firstOrNull { it.id == who }?.name ?: (if (who == "other") tr("your hosting company") else prov?.str("name"))
        ?: model?.str("providerName").orEmpty()

    // S4's Back until the engine says it left its plan step (KeyStep.taken), so S3 does not send the person back.
    var leftPlan by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(model) { if (leftPlan && model?.str("step") != "plan") leftPlan = false }
    fun goBack() {
        if (at == "host-key") PhoneSetup.act("cancel")
        if (at == "host-plan") { leftPlan = true; PhoneSetup.act("back") }
        set(SetupFlow.back(flow))
    }
    val canBack = SetupFlow.canBack(flow)
    BackHandler(enabled = canBack) { goBack() }

    val p = LocalPalette.current
    val def = SetupFlow.screen(at)
    val mascotSay = when (at) {
        "where" -> tr("Hi! First, a home for your agents.")
        "own-server" -> tr("Quick check — then we will connect it.")
        "host" -> tr("Any of these works. The first one fits you best.")
        "host-key" -> tr("This is the only fiddly part, promise.")
        "host-plan" -> if (model?.str("kind") == "setup") tr("Pick the VPS, I do the rest.") else tr("The recommended size is plenty to start.")
        "host-other" -> tr("Plenty of choice out there.")
        "manual" -> tr("Take your time, I’ll wait here.")
        "command" -> tr("One line, and the server does the rest.")
        "agent" -> tr("Your coding agent can handle this.")
        "progress" -> {
            val step = model?.str("step").orEmpty()
            val createFailed = model != null && watch == null && PhoneSetupRules.rentFailed(model!!)
            val ended = end != null || (watch != null && watch!!.str("phase") in ENDED)
            val failed = watch?.str("phase") == "failed" || createFailed
            val canConnect = watch?.obj("join") != null && !ended
            when {
                failed -> tr("Hmm, something got stuck. Let’s look.")
                canConnect -> tr("Your server is ready!")
                else -> tr("Grab a coffee, I’ll keep an eye on it.")
            }
        }
        "invite" -> tr("Welcome!")
        else -> null
    }
    Column(Modifier.fillMaxSize().background(p.bg).safeDrawingPadding()) {
        WizardHeaderBar(
            states = SetupFlow.phaseStates(flow, ctx),
            onBack = if (canBack) ::goBack else null,
        )
        Column(
            Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 18.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            mascotSay?.let { WizardMascot(it) }
            pageError?.let { Text(tr(it), color = p.danger) }
            when (at) {
                "where" -> WhereScreen(flow, onGo = { go(SetupFlow.Answers(where = it)) }, onDemo = onDemo)
                "own-server" -> OwnServerScreen(flow) { pick -> go(SetupFlow.Answers(ownServer = pick)) }
                "host" -> HostScreen(flow) { pick -> go(SetupFlow.Answers(host = pick)) }
                "host-key" -> HostKeyScreen(flow, who, companyName, model, leftPlan) { byHand -> go(SetupFlow.Answers(byHand = byHand)) }
                "host-plan" -> HostPlanScreen(companyName, model) { go() }
                "host-other" -> HostOtherScreen(providers, texts != null, flow) { go(SetupFlow.Answers(other = it)) }
                "manual" -> ManualScreen(flow, who, companyName, prov, texts != null) { useKey -> go(SetupFlow.Answers(useKey = useKey)) }
                "command" -> CommandScreen(texts) { go() }
                "agent" -> AgentScreen(texts) { go() }
                "progress" -> ProgressScreen(model, watch, end, companyName, prov,
                    // Back to S4 with the Back it had before the rent (SetupFlow.retrace), as on the web and the iPhone.
                    onTryAgain = { set(SetupFlow.retrace(SetupFlow.decode(saved) ?: flow, ctx, "host-plan")) },
                ) {
                    PhoneSetup.forget(joined = false)
                    PhoneSetup.act("cancel")
                    jump("where", commit = true)
                }
                "invite" -> InviteScreen(joining, joinError, onPair)
                else -> Text(tr(def.title), style = MaterialTheme.typography.headlineSmall, color = p.ink)
            }
        }
    }
    ask?.takeIf { !it.auto }?.let { a ->
        var connecting by remember(a) { mutableStateOf(false) }
        AlertDialog(
            onDismissRequest = { if (!connecting) PhoneSetup.dismissJoin() },
            title = { Text(tr("Connect to your new server?")) },
            text = { Text(tr("Dreamshift at {control} ({ip}). Connect only to your own server.", "control" to a.control, "ip" to a.ip)) },
            confirmButton = {
                Button(enabled = !connecting, onClick = {
                    connecting = true
                    onConnect(a.code) { ok -> connecting = false; if (ok) PhoneSetup.forget(joined = true) else PhoneSetup.dismissJoin() }
                }) { Text(if (connecting) tr("Connecting…") else tr("Connect")) }
            },
            dismissButton = { TextButton(enabled = !connecting, onClick = { PhoneSetup.dismissJoin() }) { Text(tr("Not now")) } },
        )
    }
}

/** Sticky Dreamshift brand + numbered phase header matching Desktop's SetupFrame (web/SetupShell.tsx). */
@Composable
internal fun WizardHeaderBar(
    states: List<SetupFlow.PhaseState>,
    onBack: (() -> Unit)? = null,
    onClose: (() -> Unit)? = null,
) {
    val p = LocalPalette.current
    val nowIdx = states.indexOfFirst { it.state == "now" }.coerceAtLeast(0)
    Column(Modifier.fillMaxWidth().background(p.bg)) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                if (onBack != null) {
                    Row(
                        modifier = Modifier.clip(RoundedCornerShape(8.dp)).clickable(onClick = onBack).padding(vertical = 4.dp, horizontal = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(3.dp),
                    ) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = null, tint = p.ink, modifier = Modifier.size(16.dp))
                        Text(tr("Back"), style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.Medium, color = p.ink)
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
                    Image(
                        painter = painterResource(R.drawable.brand_dreamshift),
                        contentDescription = null,
                        modifier = Modifier.size(20.dp).clip(RoundedCornerShape(5.dp)),
                    )
                    Text(
                        text = "Dreamshift", // i18n-ignore: product name
                        fontFamily = FontFamily.Serif,
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 18.sp,
                        letterSpacing = (-0.025).em,
                        color = p.ink,
                    )
                }
                Spacer(Modifier.weight(1f))
                if (states.isNotEmpty()) {
                    Text(
                        text = tr("{n} of {total}", "n" to "${nowIdx + 1}", "total" to "${states.size}"),
                        style = MaterialTheme.typography.labelSmall,
                        color = p.inkFaint,
                    )
                }
                if (onClose != null) {
                    TextButton(onClick = onClose, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp)) {
                        Text(tr("Close"), style = MaterialTheme.typography.labelLarge, color = p.inkMuted)
                    }
                }
            }
            PhaseBar(states)
        }
        HorizontalDivider(thickness = 1.dp, color = p.line)
    }
}

/** The phases of the wizard: numbered pills connected by hairlines, done ones ticked, active one named. */
@Composable
internal fun PhaseBar(states: List<SetupFlow.PhaseState>, modifier: Modifier = Modifier) {
    val p = LocalPalette.current
    // Centered on the screen like the web's phase bar (web/SetupShell.tsx).
    Row(modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally), verticalAlignment = Alignment.CenterVertically) {
        states.forEachIndexed { idx, s ->
            if (idx > 0) {
                Box(Modifier.widthIn(min = 8.dp, max = 16.dp).height(1.dp).background(if (s.state == "todo") p.line else p.inkMuted.copy(alpha = 0.45f)))
            }
            val now = s.state == "now"
            val done = s.state == "done"
            Row(
                modifier = Modifier
                    .clip(CircleShape)
                    .background(if (now) p.bubble else Color.Transparent)
                    .padding(start = 3.dp, top = 3.dp, bottom = 3.dp, end = if (now) 9.dp else 3.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(20.dp)
                        .clip(CircleShape)
                        .background(when { now -> p.ink; done -> p.surfaceStrong; else -> p.bubble }),
                    contentAlignment = Alignment.Center,
                ) {
                    if (done) {
                        Icon(Icons.Filled.Check, contentDescription = null, tint = p.ink, modifier = Modifier.size(dev.taskdesk.mobile.ui.IconSize.inline))
                    } else {
                        Text(
                            text = "${idx + 1}", // i18n-ignore: step number
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = if (now) p.onInk else p.inkFaint,
                        )
                    }
                }
                if (now) {
                    Text(
                        text = tr(s.label),
                        style = MaterialTheme.typography.labelMedium,
                        color = p.ink,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                    )
                }
            }
        }
    }
}

/** The Dreamshift Corona Bot + speech bubble at the top of each wizard screen (matches web/Mascot.tsx). */
@Composable
internal fun WizardMascot(say: String) {
    val p = LocalPalette.current
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(11.dp)) {
        BotFace(face = BotRules.DEFAULT_FACE, state = BotAvatarState.WORKING, size = 44.dp)
        Surface(
            shape = RoundedCornerShape(14.dp),
            color = p.surface,
            border = BorderStroke(1.dp, p.line),
        ) {
            Text(
                text = say,
                style = MaterialTheme.typography.bodySmall,
                color = p.ink,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
            )
        }
    }
}

/** Compact architecture diagram on S1 (matches web/DataFlow.tsx): Your devices ⇄ Your server → Your AI account.
 *  "Your server" uses a generic server rack icon (not the Dreamshift brand mark) so it never implies data lives with Dreamshift. */
@Composable
private fun SetupDataFlowCard() {
    val p = LocalPalette.current
    val transition = rememberInfiniteTransition(label = "dataflow") // i18n-ignore: animation label
    val travel by transition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(1800), RepeatMode.Reverse),
        label = "pulse", // i18n-ignore: animation label
    )
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = p.surface,
        border = BorderStroke(1.dp, p.line),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 12.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    Surface(shape = RoundedCornerShape(8.dp), color = p.bubble) {
                        Text("PC · 📱".take(2), color = p.ink, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(horizontal = 8.dp, vertical = 5.dp)) // i18n-ignore: monogram
                    }
                    Text(tr("Your devices"), style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = p.ink, textAlign = TextAlign.Center)
                }
                DataFlowLink(label = tr("encrypted"), locked = true, travel = travel, modifier = Modifier.weight(0.9f))
                Surface(
                    shape = RoundedCornerShape(11.dp),
                    color = p.bubble,
                    border = BorderStroke(1.dp, p.line),
                ) {
                    Column(
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 9.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Box(Modifier.size(30.dp), contentAlignment = Alignment.Center) {
                            Surface(
                                shape = RoundedCornerShape(7.dp),
                                color = p.surface,
                                border = BorderStroke(1.dp, p.line),
                                modifier = Modifier.size(28.dp),
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    ServerRackGlyph(tint = p.ink)
                                }
                            }
                            Dot(tone = DotTone.ok, size = PartSize.sm, modifier = Modifier.align(Alignment.TopEnd))
                        }
                        Text(tr("Your server"), style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = p.ink, textAlign = TextAlign.Center, maxLines = 2)
                    }
                }
                DataFlowLink(label = tr("prompts only"), locked = false, travel = travel, modifier = Modifier.weight(0.9f))
                Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    Surface(shape = RoundedCornerShape(8.dp), color = p.bubble) {
                        Text("AI", color = p.ink, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp)) // i18n-ignore: monogram
                    }
                    Text(tr("Your AI account"), style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = p.ink, textAlign = TextAlign.Center)
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Icon(Icons.Filled.Lock, contentDescription = null, tint = p.inkMuted, modifier = Modifier.size(dev.taskdesk.mobile.ui.IconSize.inline))
                Text(tr("Only you own your data"), style = MaterialTheme.typography.labelSmall, color = p.inkMuted)
            }
        }
    }
}

@Composable
private fun ServerRackGlyph(tint: Color) {
    Canvas(Modifier.size(dev.taskdesk.mobile.ui.IconSize.inline)) {
        val sw = size.width * 0.11f
        val cr = CornerRadius(size.width * 0.12f, size.width * 0.12f)
        val w = size.width * 0.84f
        val h = size.height * 0.32f
        val x = size.width * 0.08f
        val y1 = size.height * 0.14f
        val y2 = size.height * 0.54f
        drawRoundRect(color = tint, topLeft = Offset(x, y1), size = Size(w, h), cornerRadius = cr, style = Stroke(width = sw))
        drawRoundRect(color = tint, topLeft = Offset(x, y2), size = Size(w, h), cornerRadius = cr, style = Stroke(width = sw))
        drawCircle(color = tint, radius = sw * 0.65f, center = Offset(x + w * 0.22f, y1 + h * 0.5f))
        drawCircle(color = tint, radius = sw * 0.65f, center = Offset(x + w * 0.22f, y2 + h * 0.5f))
    }
}

@Composable
private fun DataFlowLink(label: String, locked: Boolean, travel: Float, modifier: Modifier = Modifier) {
    val p = LocalPalette.current
    Column(modifier, horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        BoxWithConstraints(Modifier.fillMaxWidth().height(8.dp), contentAlignment = Alignment.CenterStart) {
            Box(Modifier.fillMaxWidth().height(1.5.dp).background(p.line))
            val maxOffset = (maxWidth - 6.dp).coerceAtLeast(0.dp)
            Dot(tone = DotTone.ok, size = PartSize.sm, modifier = Modifier.offset(x = maxOffset * travel))
        }
        // The lock above the label and up to two lines: beside the lock, on one line, "encrypted" and "prompts only"
        // were clipped to "encrypt" and "prompts" on a phone.
        if (locked) Icon(Icons.Filled.Lock, contentDescription = null, tint = p.inkFaint, modifier = Modifier.size(dev.taskdesk.mobile.ui.IconSize.inline))
        Text(label, fontSize = 10.sp, lineHeight = 12.sp, color = p.inkFaint, textAlign = TextAlign.Center, maxLines = 2)
    }
}

@Composable
internal fun WizardTitle(text: String, lede: String? = null) {
    val p = LocalPalette.current
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(text, style = MaterialTheme.typography.headlineSmall, color = p.ink, fontWeight = FontWeight.Bold)
        if (!lede.isNullOrEmpty()) Text(lede, style = MaterialTheme.typography.bodyMedium, color = p.inkMuted)
    }
}

@Composable
internal fun Primary(label: String, enabled: Boolean = true, busy: Boolean = false, onClick: () -> Unit) {
    Button(
        onClick = onClick,
        enabled = enabled && !busy,
        shape = RoundedCornerShape(12.dp),
        modifier = Modifier.fillMaxWidth().height(48.dp),
    ) {
        Text(label, fontWeight = FontWeight.SemiBold, modifier = Modifier.busy(busy))
    }
}

@Composable
internal fun SecondaryButton(label: String, brandMark: Boolean = false, enabled: Boolean = true, onClick: () -> Unit) {
    val p = LocalPalette.current
    OutlinedButton(
        onClick = onClick,
        enabled = enabled,
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, p.line),
        colors = ButtonDefaults.outlinedButtonColors(containerColor = p.surface, contentColor = p.ink),
        modifier = Modifier.fillMaxWidth().height(44.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (brandMark) {
                Image(
                    painter = painterResource(R.drawable.brand_dreamshift),
                    contentDescription = null,
                    modifier = Modifier.size(18.dp).clip(RoundedCornerShape(4.5.dp)),
                )
            }
            Text(label, fontWeight = FontWeight.SemiBold)
        }
    }
}

@Composable
private fun Note(text: String) = Text(text, color = LocalPalette.current.inkFaint, style = MaterialTheme.typography.bodySmall)

private fun hostMonogram(id: String): String = when (id) {
    "hetzner" -> "H" // i18n-ignore: brand monogram
    "digitalocean" -> "DO" // i18n-ignore: brand monogram
    "vultr" -> "V" // i18n-ignore: brand monogram
    "linode" -> "A" // i18n-ignore: brand monogram
    else -> "…" // i18n-ignore: symbol
}

@Composable
private fun WhereScreen(flow: SetupFlow.Flow, onGo: (String) -> Unit, onDemo: () -> Unit) {
    val ctx = LocalContext.current
    val p = LocalPalette.current
    val a = flow.answers.where
    var pick by rememberSaveable { mutableStateOf(if (a == "existing") "existing" else "rent") }
    WizardTitle(tr(SetupFlow.screen("where").title), tr("Dreamshift runs on a small server that stays on while your computer sleeps, so your agents keep working and you can reach them from your phone."))
    Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Choice(pick == "rent", tr("Set up a new server for me"), null, badge = tr("Recommended"), monogram = "☁") { pick = "rent" } // i18n-ignore: symbol
        Choice(pick == "existing", tr("I already have a server"), null, monogram = ">_") { pick = "existing" } // i18n-ignore: symbol
    }
    SetupDataFlowCard()
    Primary(tr("Continue")) { onGo(pick) }
    SecondaryButton(tr("Try the demo"), brandMark = true, onClick = onDemo)
    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
        TextButton(onClick = { openPrivacy(ctx) }) { Text(tr("Privacy policy"), style = MaterialTheme.typography.labelSmall, color = p.inkFaint) }
    }
}

@Composable
private fun OwnServerScreen(flow: SetupFlow.Flow, onGo: (String) -> Unit) {
    val a = flow.answers.ownServer
    var pick by rememberSaveable { mutableStateOf(if (a == "invite") "invite" else "install") }
    WizardTitle(tr(SetupFlow.screen("own-server").title), tr("Choose whether you need to install Dreamshift on this server or connect to an existing installation."))
    Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Choice(pick == "install", tr("Dreamshift is not on the server yet"), tr("Install Dreamshift on an Ubuntu server you already rent. You run one command and Dreamshift does the rest."), badge = tr("Default"), monogram = "↓") { pick = "install" } // i18n-ignore: symbol
        Choice(pick == "invite", tr("Dreamshift is already installed on my server"), tr("You set it up before and have an invite link from it."), monogram = "⌗") { pick = "invite" } // i18n-ignore: symbol
    }
    Primary(tr("Continue")) { onGo(pick) }
}

@Composable
private fun HostScreen(flow: SetupFlow.Flow, onGo: (String) -> Unit) {
    val tz = remember { TimeZone.getDefault().id }
    val rec = SetupFlow.recommendedHost(tz)
    val shown = HOSTS.filter { it.id == rec } + HOSTS.filter { it.id != rec }
    var pick by rememberSaveable { mutableStateOf(flow.answers.host ?: rec) }
    WizardTitle(tr(SetupFlow.screen("host").title), tr("You rent the server there and pay them directly. Dreamshift does the setup."))
    Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        shown.forEach { h ->
            val note = if (h.id == "hetzner" && !SetupFlow.inEurope(tz)) tr("Lowest price in Europe, but much more expensive outside Europe.") else tr(h.note)
            Choice(pick == h.id, h.name, note, badge = if (h.id == rec) tr("Recommended") else null, monogram = hostMonogram(h.id)) { pick = h.id }
        }
        Choice(pick == "other", tr("Another hosting company"), tr("AWS, Hostinger, OVHcloud and more, or let a coding agent do it."), monogram = "…") { pick = "other" } // i18n-ignore: symbol
    }
    Primary(tr("Continue")) { onGo(pick) }
}

@Composable
private fun HostKeyScreen(flow: SetupFlow.Flow, who: String?, company: String, model: JsonObject?, leftPlan: Boolean, onGo: (Boolean) -> Unit) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    val clip = LocalClipboardManager.current
    var key by remember { mutableStateOf("") }
    var sent by remember { mutableStateOf(false) }
    val fromSteps = flow.history.lastOrNull() == "manual"
    // The engine runs this company's flow: its token step (from S2, from Hostinger's steps, or after the app was closed).
    LaunchedEffect(who) { if (KeyStep.start(PhoneSetup.model.value, who, known = true)) PhoneSetup.open(who!!) }
    // Once the engine read the account with the key (its plan step), on to S4. Only the engine's model counts (KeyStep):
    // `sent` is gone when the screen is drawn again, and a taken key must never sit on S3 in silence.
    LaunchedEffect(model, leftPlan) {
        val m = model ?: return@LaunchedEffect
        if (KeyStep.taken(m, leftPlan)) { sent = false; onGo(false); return@LaunchedEffect }
        if (sent && m.str("error").isNotEmpty() && m.str("busy").isEmpty()) sent = false
    }
    val busy = sent || model?.str("busy").orEmpty().isNotEmpty()
    WizardTitle(
        tr(SetupFlow.screen("host-key").title, "company" to company),
        tr("Dreamshift rents the server in your {company} account. For that it needs an API key: a password that only lets Dreamshift manage servers there.", "company" to company),
    )
    val steps = listOf(tr("Open {company} and sign in, or create a free account.", "company" to company)) + (KEY_STEPS[who.orEmpty()] ?: listOf(KEY_STEP_ANY)).map { tr(it) } + tr("Paste it here:")
    steps.forEachIndexed { i, s -> NumberedStep(i + 1, s) }
    model?.str("tokenUrl")?.takeIf { it.isNotEmpty() }?.let { url -> OutlinedButton(onClick = { openUrl(ctx, url) }) { Text(tr("Open {company}", "company" to company)) } }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
            value = key, onValueChange = { key = it }, singleLine = true, modifier = Modifier.weight(1f),
            label = { Text(tr("API key")) },
            placeholder = { model?.str("tokenMasked")?.takeIf { it.isNotEmpty() }?.let { Text(it) } },
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
            enabled = !busy,
        )
        OutlinedButton(onClick = { key = clip.getText()?.text?.trim().orEmpty() }, enabled = !busy) { Text(tr("Paste")) }
    }
    model?.let { m -> if (m.str("busy").isNotEmpty()) Busy(engineText(m, "busy")); ErrorText(m) }
    Note(tr("The key stays on this phone and is deleted once your server runs."))
    Primary(if (busy) tr("Checking the key…") else tr("Continue"), enabled = key.isNotBlank() && model != null, busy = busy) {
        // The key goes to the engine once and leaves this screen's state at once.
        PhoneSetup.token(key.trim()); key = ""; sent = true
    }
    if (!fromSteps && who != "hostinger") TextButton(onClick = { onGo(true) }) { Text(tr("Create the server by hand instead")) }
}

@Composable
private fun HostPlanScreen(company: String, model: JsonObject?, onRented: () -> Unit) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    var renting by remember { mutableStateOf(false) }
    // The error on screen at the Rent click (an earlier try's, still shown after Try again) is not this try's answer:
    // only a new one ends `renting` (the flow clears it first), as on the web (web/ServerWizard.tsx).
    var rentErr by remember { mutableStateOf("") }
    // The Create started (it answers at once with `creating`): on to the progress, no way back into renting.
    LaunchedEffect(model, renting) {
        val m = model ?: return@LaunchedEffect
        if (renting && (m.bool("creating") || m.str("step") == "creating" || m.str("step") == "done")) { renting = false; onRented() }
        if (renting && m.str("error").isNotEmpty() && m.str("step") == "plan" && m.str("error") != rentErr) renting = false
        if (renting) rentErr = m.str("error")
    }
    val setupKind = model?.str("kind") == "setup"
    WizardTitle(
        tr(SetupFlow.screen("host-plan").title),
        if (setupKind) tr("Dreamshift sets up one VPS you bought at {company}. Only a VPS that is not set up yet shows here.", "company" to company)
        else tr("The recommended size fits one person with several agents at once."),
    )
    val m = model
    if (m == null || m.str("step") != "plan") {
        if (m != null) { if (m.str("busy").isNotEmpty()) Busy(engineText(m, "busy")) else Busy(tr("One moment…")); ErrorText(m) } else Busy(tr("One moment…"))
        return
    }
    Pending(m)
    if (setupKind) {
        val vps = m.objs("vps")
        if (vps.isEmpty()) Text(tr("No VPS waits for its setup at {company}.", "company" to company), color = p.inkMuted)
        Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            vps.forEach { v ->
                Choice(v.str("id") == m.str("vpsId"), v.str("hostname").ifEmpty { v.str("plan") }, listOf(v.str("plan"), engineText(v, "spec"), v.str("ip")).filter { it.isNotEmpty() }.joinToString(" · ")) { PhoneSetup.act("vps", mapOf("id" to v.str("id"))) }
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(onClick = { PhoneSetup.act("reload") }) { Text(tr("Look again")) }
            m.str("buyUrl").takeIf { it.isNotEmpty() }?.let { url -> TextButton(onClick = { openUrl(ctx, url) }) { Text(tr("Buy a VPS at {company}", "company" to company)) } }
        }
    } else {
        val regions = m.objs("regions")
        if (regions.isNotEmpty()) {
            Text(tr("Location"), style = MaterialTheme.typography.labelLarge, color = p.inkMuted)
            Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                regions.forEach { r -> Choice(r.str("id") == m.str("region"), tr(r.str("label")), null) { PhoneSetup.act("region", mapOf("id" to r.str("id"))) } }
            }
        }
        val tiers = m.objs("tiers")
        if (tiers.isNotEmpty()) {
            Text(tr("Size"), style = MaterialTheme.typography.labelLarge, color = p.inkMuted)
            Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                tiers.forEach { t ->
                    val name = TIER[t.str("id")]
                    val title = if (name != null) tr(name.first) + " · " + tr(name.second) else tr(t.str("label"))
                    val about = if (!t.bool("available")) tr("Not offered in this location. Pick another location.")
                    else listOfNotNull(
                        t.str("price").takeIf { it.isNotEmpty() }?.let { tr("{price} a month.", "price" to it) },
                        // A dearer size standing in for one not offered here (cloudcreate.cjs tiersIn `instead`).
                        t.str("instead").takeIf { it.isNotEmpty() && t.str("sizeLabel").isNotEmpty() }?.let { tr("{instead} is not offered in {place}, so this is the {size}, which costs more.", "instead" to it, "place" to t.str("place"), "size" to t.str("sizeLabel")) },
                        name?.let { tr(it.third) } ?: tr(t.str("note")),
                    ).joinToString(" ")
                    Choice(t.str("id") == m.str("tier"), title, about, enabled = t.bool("available")) { PhoneSetup.act("tier", mapOf("id" to t.str("id"))) }
                }
            }
        }
    }
    if (m.str("busy").isNotEmpty()) Busy(engineText(m, "busy"))
    ErrorText(m)
    val price = m.str("price")
    if (!setupKind && price.isNotEmpty()) Note(tr("{company} bills you {price} a month until you delete the server.", "company" to company, "price" to price))
    val ready = if (setupKind) m.str("vpsId").isNotEmpty() else m.str("size").isNotEmpty() || price.isNotEmpty()
    val label = if (setupKind) tr("Set up this VPS") else if (price.isNotEmpty()) tr(SetupFlow.screen("host-plan").primary, "price" to price) else tr("Rent server")
    Primary(label, enabled = ready && m.str("busy").isEmpty(), busy = renting) { rentErr = m.str("error"); renting = true; PhoneSetup.act("create") }
}

/** An unfinished create (the pending record): what it means, its console and Forget it (asked twice). */
@Composable
private fun Pending(m: JsonObject) {
    val pd = m.obj("pending") ?: return
    val p = LocalPalette.current
    val ctx = LocalContext.current
    val name = pd.str("providerName")
    WarnBox {
        Text(tr("A server creation at {company} did not finish", "company" to name), color = p.ink, fontWeight = FontWeight.Medium)
        Text(tr("It may have made a server. Dreamshift looks for that server before it makes a new one."), color = p.ink)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            pd.str("consoleUrl").takeIf { it.isNotEmpty() }?.let { url -> TextButton(onClick = { openUrl(ctx, url) }) { Text(tr("Open {company}", "company" to name)) } }
            if (m.bool("confirmForget")) {
                TextButton(onClick = { PhoneSetup.act("forget", mapOf("sure" to "1")) }) { Text(tr("Yes, forget it"), color = p.danger) }
                TextButton(onClick = { PhoneSetup.act("unforget") }) { Text(tr("Keep it")) }
            } else TextButton(onClick = { PhoneSetup.act("forget") }) { Text(tr("Forget it")) }
        }
    }
}

@Composable
private fun HostOtherScreen(providers: List<JsonObject>, loaded: Boolean, flow: SetupFlow.Flow, onGo: (String) -> Unit) {
    val others = providers.filter { it.str("id") !in SetupFlow.RENT }
    var pick by rememberSaveable { mutableStateOf(flow.answers.other ?: "lightsail") }
    val list = others.map { it.str("id") } + "agent"
    val chosen = if (pick in list) pick else list.first()
    WizardTitle(tr(SetupFlow.screen("host-other").title), tr("You create the server there yourself, with a short setup text from Dreamshift. Or a coding agent does it for you."))
    if (!loaded) Busy(tr("One moment…"))
    Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        others.forEach { o ->
            val other = o.str("id") == "other"
            Choice(chosen == o.str("id"), if (other) tr("Any other hosting company") else o.str("name"), if (other) tr("Any server with Ubuntu 24.04.") else tr(o.str("where"))) { pick = o.str("id") }
        }
        Choice(chosen == "agent", tr("Let my coding agent do it"), tr("Claude Code, Codex or another coding agent creates the server for you.")) { pick = "agent" }
    }
    Primary(tr("Continue"), enabled = others.isNotEmpty() || chosen == "agent") { onGo(chosen) }
}

@Composable
private fun ManualScreen(flow: SetupFlow.Flow, who: String?, company: String, prov: JsonObject?, loaded: Boolean, onGo: (Boolean) -> Unit) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    val clip = LocalClipboardManager.current
    var copied by remember { mutableStateOf(false) }
    var flash by remember { mutableStateOf<String?>(null) }
    val line = prov?.str("kind") == "line"
    WizardTitle(
        tr(SetupFlow.screen("manual").title, "company" to company),
        if (line) tr("You create the server in your {company} account, then paste a short setup text into its console. It installs Dreamshift on its own.", "company" to company)
        else tr("You create the server in your {company} account. A short setup text makes it install Dreamshift on its own.", "company" to company),
    )
    if (prov == null) {
        if (!loaded) Busy(tr("One moment…"))
        return
    }
    prov.arr("steps").mapNotNull { (it as? JsonPrimitive)?.content }.forEachIndexed { i, s -> NumberedStep(i + 1, tr(s)) }
    val data = prov.str("userData")
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedButton(onClick = { clip.setText(AnnotatedString(data)); copied = true }) { Text(if (copied) tr("Copied") else tr("Copy setup text")) }
        prov.str("url").takeIf { it.isNotEmpty() }?.let { url ->
            Button(onClick = {
                clip.setText(AnnotatedString(data)); copied = true
                openUrl(ctx, url)
                flash = tr("The setup text is on your clipboard, and {name} opened in your browser.", "name" to prov.str("name"))
            }) { Text(tr("Open {company}", "company" to company)) }
        }
    }
    flash?.let { Note(it) }
    Note(tr("This screen moves on by itself once your server starts the install."))
    val viaKey = who in SetupFlow.KEY_SETUP && flow.history.lastOrNull() != "host-key"
    if (viaKey) {
        Note(tr("Bought a VPS there already?"))
        TextButton(onClick = { onGo(true) }, contentPadding = PaddingValues(0.dp)) { Text(tr("Let Dreamshift set it up with an API key")) }
    }
    Primary(tr(SetupFlow.screen("manual").primary)) { onGo(false) }
}

@Composable
private fun CommandScreen(texts: JsonObject?, onGo: () -> Unit) {
    val line = texts?.str("line").orEmpty()
    WizardTitle(tr(SetupFlow.screen("command").title), tr("Sign in to your server (SSH, or the browser console of your hosting company) and run this as root. It installs Dreamshift; you watch the progress here."))
    if (line.isEmpty()) Busy(tr("One moment…")) else CodeBox(tr("The command"), line, tr("Copy command"))
    Note(tr("Your server needs Ubuntu 24.04, 4 CPUs and 8 GB memory, and should be used only for Dreamshift. The command works once, for this setup."))
    Note(tr("This screen moves on by itself once your server starts the install."))
    Primary(tr(SetupFlow.screen("command").primary), enabled = line.isNotEmpty(), onClick = onGo)
}

@Composable
private fun AgentScreen(texts: JsonObject?, onGo: () -> Unit) {
    val prompt = texts?.str("prompt").orEmpty()
    WizardTitle(tr(SetupFlow.screen("agent").title), tr("Paste this into Claude Code, Codex or another coding agent. It creates a server or uses one you have, and installs Dreamshift on it."))
    if (prompt.isEmpty()) Busy(tr("One moment…")) else CodeBox(tr("The prompt"), prompt, tr("Copy"))
    Primary(tr(SetupFlow.screen("agent").primary), enabled = prompt.isNotEmpty(), onClick = onGo)
}

/** A text to copy (the command, the prompt) with its heading and a Copy button. */
@Composable
private fun CodeBox(head: String, text: String, copy: String) {
    val p = LocalPalette.current
    val clip = LocalClipboardManager.current
    var copied by remember(text) { mutableStateOf(false) }
    Surface(shape = RoundedCornerShape(12.dp), color = p.bubble, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(head, color = p.ink, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                OutlinedButton(onClick = { clip.setText(AnnotatedString(text)); copied = true }) { Text(if (copied) tr("Copied") else copy) }
            }
            Text(text, color = p.ink, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, maxLines = 12)
        }
    }
}

/** S5: the rent and the install live (setupclaim.cjs `viewOf`), Connect to my server and Start over. */
@Composable
private fun ProgressScreen(model: JsonObject?, v: JsonObject?, end: JsonObject?, company: String, prov: JsonObject?, onTryAgain: () -> Unit, onStartOver: () -> Unit) {
    val p = LocalPalette.current
    val clip = LocalClipboardManager.current
    var copied by remember { mutableStateOf(false) }
    var showText by remember { mutableStateOf(false) }
    val step = model?.str("step").orEmpty()
    val rented = model != null && v == null && (model.bool("creating") || step == "creating" || step == "done")
    val createFailed = model != null && v == null && PhoneSetupRules.rentFailed(model)
    val endView = end?.obj("view")
    val ended = end != null || (v != null && v.str("phase") in ENDED)
    val failed = v?.str("phase") == "failed" || createFailed
    val canConnect = v?.obj("join") != null && !ended
    val title = when {
        failed -> tr("Something stopped the setup")
        canConnect || v?.str("phase") == "ready" -> tr("Your server is ready")
        ended -> tr((endView ?: v)?.str("title").orEmpty().ifEmpty { "The setup ended" })
        else -> tr(SetupFlow.screen("progress").title)
    }
    val lede = when {
        createFailed -> null
        ended -> (endView ?: v)?.str("body")?.takeIf { it.isNotEmpty() }?.let { tr(it) }
        failed -> tr("Below is where it stopped and what helps.")
        canConnect -> null
        else -> tr("This takes 10 to 15 minutes. You can close the app: it goes on when you open it again.")
    }
    WizardTitle(title, lede)
    if (v != null && !ended) LinearProgressIndicator(progress = { PhoneSetupRules.progress(v) }, modifier = Modifier.fillMaxWidth())
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (rented || createFailed) {
            val name = model?.str("providerName").orEmpty().ifEmpty { company }
            StepRow(if (createFailed) "failed" else if (step == "done") "done" else "running",
                if (step == "done") tr("Server rented at {company}", "company" to name) else tr("Renting the server at {company}", "company" to name),
                model?.takeIf { it.str("busy").isNotEmpty() }?.let { engineText(it, "busy") })
        }
        val steps = v?.objs("steps").orEmpty()
        steps.forEach { s -> StepRow(s.str("status"), tr(s.str("label")), s.str("text").takeIf { it.isNotEmpty() && s.str("status") != "pending" }?.let { tr(it) }) }
        if (steps.isEmpty() && !rented && !createFailed && !ended) StepRow("running", tr("Waiting for your server"), tr("It reports here a minute or two after it started."))
    }
    if (createFailed && model != null) {
        ErrorText(model)
        // Refused before a server was made (a limit at the hosting company, a size sold out): S4 again, the plan kept.
        if (step == "plan") OutlinedButton(onClick = onTryAgain) { Text(tr("Try again")) }
    }
    v?.obj("fix")?.takeIf { !ended }?.let { f ->
        WarnBox {
            Text(tr("Open {ports} in the firewall at {name}. The setup goes on by itself after that. {text}", "ports" to f.str("ports"), "name" to f.str("name"), "text" to tr(f.str("text"))), color = p.ink)
        }
    }
    v?.str("error")?.takeIf { it.isNotEmpty() && !ended }?.let { Text(tr(it), color = p.danger) }
    if (v != null && !ended && PhoneSetupRules.offersCopy(v)) {
        OutlinedButton(onClick = { clip.setText(AnnotatedString(PhoneSetupRules.agentCopy(v))); copied = true }) {
            Text(if (copied) tr("Copied") else tr("Copy for my agent"))
        }
    }
    // The setup text again, for a server made by hand that has not reported yet.
    if (prov != null && !rented && !ended && v?.objs("steps").isNullOrEmpty()) {
        TextButton(onClick = { showText = !showText }, contentPadding = PaddingValues(0.dp)) { Text(if (showText) tr("Hide the setup text") else tr("Show the setup text again")) }
        if (showText) CodeBox(tr("Copy setup text"), prov.str("userData"), tr("Copy"))
    }
    Primary(tr(SetupFlow.screen("progress").primary), enabled = canConnect) { v?.let { PhoneSetup.askJoin(it) } }
    if (failed || ended) TextButton(onClick = onStartOver, modifier = Modifier.fillMaxWidth()) { Text(tr("Start over")) }
}

@Composable
private fun StepRow(status: String, label: String, text: String?) {
    val p = LocalPalette.current
    IconLabel(icon = {
        val kind = when (status) {
            "done" -> StatusKind.DONE
            "running" -> StatusKind.WORKING
            "failed" -> StatusKind.FAILED
            else -> StatusKind.IDLE
        }
        StatusMark(kind, label = when (kind) {
                StatusKind.DONE -> tr("Done")
                StatusKind.WORKING -> tr("Working")
                StatusKind.FAILED -> tr("Failed")
                else -> tr("Open##state")
            })
    }, gap = 10.dp, fill = true) {
        Column {
            Text(label, color = if (status == "pending") p.inkFaint else p.ink)
            text?.let { Text(it, color = p.inkMuted, style = MaterialTheme.typography.bodySmall) }
        }
    }
}

/** J1: the invite link, pasted or scanned (the phone has a camera: PHONE_WHY "invite:scan"), or the short code typed by hand (TypeCode). */
@Composable
private fun InviteScreen(joining: Boolean, joinError: String?, onPair: (String) -> Boolean) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    val clip = LocalClipboardManager.current
    var code by rememberSaveable { mutableStateOf("") }
    var bad by remember { mutableStateOf(false) }
    var scanning by remember { mutableStateOf(false) }
    var allowed by remember { mutableStateOf(cameraAllowed(ctx)) }
    var denied by remember { mutableStateOf(false) }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { ok -> allowed = ok; denied = !ok; if (!ok) scanning = false }
    fun connect(text: String) { bad = !onPair(text.trim()) }
    WizardTitle(tr(SetupFlow.screen("invite").title), tr("Paste the invite link from your server."))
    if (joining) {
        Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
            EclipseMark(Modifier.padding(bottom = 54.dp), size = 64.dp)
            ShimmerText(tr("Connecting to Dreamshift"), durationMillis = 3200)
        }
    }
    joinError?.let { Text(it, color = p.danger) }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
            value = code, onValueChange = { code = it; bad = false }, singleLine = true, modifier = Modifier.weight(1f),
            label = { Text(tr("Invite link")) }, placeholder = { Text("taskdesk://join?…") }, // i18n-ignore: a link's form
            isError = bad, supportingText = { if (bad) Text(tr("Not a Dreamshift code.")) },
            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false), enabled = !joining,
        )
        OutlinedButton(onClick = { code = clip.getText()?.text?.trim().orEmpty(); bad = false }, enabled = !joining) { Text(tr("Paste")) }
    }
    if (hasCamera(ctx)) {
        if (scanning && allowed) {
            Box(Modifier.fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(16.dp))) {
                QrScanner(onCode = { c -> if (!joining) { if (onPair(c)) scanning = false else bad = true } }, modifier = Modifier.fillMaxSize())
            }
            TextButton(onClick = { scanning = false }) { Text(tr("Hide")) }
        } else SecondaryButton(tr("Scan the QR code"), enabled = !joining) { scanning = true; if (!allowed) ask.launch(Manifest.permission.CAMERA) }
        if (denied) Note(tr("Dreamshift may not use the camera, so it cannot scan the code. Allow it, or type the code below."))
    }
    // The server's address and the short code under the QR code (Add phone), when neither scan nor paste works.
    var typing by rememberSaveable { mutableStateOf(false) }
    TextButton(onClick = { typing = !typing }, enabled = !joining) { Text(if (typing) tr("Hide") else tr("Type the code instead")) }
    if (typing) dev.taskdesk.mobile.ui.TypeCode(enabled = !joining, onPair = onPair)
    Note(tr("Where to find it: on a computer that already uses this server, open Settings › Environments › Add › Add computer. Or ask the person who set it up. Just installed the server? Its install printed one at the end. On the server itself, {cmd} makes a new one.", "cmd" to "sudo taskdesk-join"))
    Primary(if (joining) tr("Connecting…") else tr(SetupFlow.screen("invite").primary), enabled = code.isNotBlank(), busy = joining) { connect(code) }
}

/** One choice of a list: a calm Dreamshift card with optional provider logo or monogram tile, title, subtext, badge and crisp custom radio ring. */
@Composable
internal fun Choice(
    on: Boolean,
    title: String,
    sub: String?,
    badge: String? = null,
    monogram: String? = null,
    tint: Color? = null,
    logoKey: String? = null,
    enabled: Boolean = true,
    onPick: () -> Unit,
) {
    val p = LocalPalette.current
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = p.surface,
        border = BorderStroke(if (on) 1.5.dp else 1.dp, if (on) p.ink else p.line),
        modifier = Modifier.fillMaxWidth().selectable(selected = on, enabled = enabled, role = Role.RadioButton, onClick = onPick),
    ) {
        Row(
            Modifier.padding(14.dp),
            verticalAlignment = if (sub.isNullOrEmpty()) Alignment.CenterVertically else Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (logoKey != null) {
                Box(
                    modifier = Modifier.size(34.dp).clip(RoundedCornerShape(9.dp)).background(p.bubble),
                    contentAlignment = Alignment.Center,
                ) { dev.taskdesk.mobile.ui.ProviderLogo(logoKey, 20) }
            } else if (monogram != null) {
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(RoundedCornerShape(9.dp))
                        .background(tint ?: if (on) p.ink.copy(alpha = 0.08f) else p.bubble),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = monogram,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Bold,
                        color = if (tint != null) Color.White else p.ink,
                    )
                }
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(title, color = if (enabled) p.ink else p.inkFaint, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f, fill = false))
                    badge?.let {
                        Surface(shape = CircleShape, color = if (on) p.ink else p.bubble) {
                            Text(it, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = if (on) p.onInk else p.ink, maxLines = 1, softWrap = false, modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp))
                        }
                    }
                }
                if (!sub.isNullOrEmpty()) Text(sub, color = p.inkMuted, style = MaterialTheme.typography.bodySmall)
            }
            Box(
                modifier = Modifier
                    .padding(top = if (sub.isNullOrEmpty()) 0.dp else 1.dp)
                    .size(20.dp)
                    .clip(CircleShape)
                    .border(1.5.dp, if (on) p.ink else p.line, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                if (on) {
                    Box(Modifier.size(10.dp).clip(CircleShape).background(p.ink))
                }
            }
        }
    }
}

@Composable
internal fun Busy(text: String) {
    ShimmerText(text)
}

@Composable
private fun ErrorText(m: JsonObject) {
    if (m.str("error").isNotEmpty()) Text(engineText(m, "error"), color = LocalPalette.current.danger)
}

@Composable
internal fun WarnBox(content: @Composable ColumnScope.() -> Unit) {
    val p = LocalPalette.current
    Surface(shape = RoundedCornerShape(12.dp), color = p.warn.copy(alpha = 0.12f), border = BorderStroke(1.dp, p.warn.copy(alpha = 0.5f)), modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) { content() }
    }
}

/** A provider's page (key, console, buy) in the phone's browser. */
internal fun openUrl(ctx: Context, url: String) {
    if (!PhoneSetupRules.httpsOnly(url)) return
    runCatching { ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
}

/** An engine text in the app's language: its key with {marks} and values (PhoneSetupRules.engineKey) through `tr`. */
internal fun engineText(m: JsonObject, field: String): String {
    val (key, vars) = PhoneSetupRules.engineKey(m, field)
    return if (key.isEmpty()) "" else tr(key, *vars)
}
