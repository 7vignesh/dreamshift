package dev.taskdesk.mobile.setup

import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.taskdesk.mobile.RemindTimes
import dev.taskdesk.mobile.api.Api
import dev.taskdesk.mobile.tr
import dev.taskdesk.mobile.ui.StatusKind
import dev.taskdesk.mobile.ui.StatusMark
import dev.taskdesk.mobile.ui.IconLabel
import dev.taskdesk.mobile.ui.LocalPalette
import dev.taskdesk.mobile.ui.qrBitmap
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import dev.taskdesk.mobile.ui.ShimmerMark

/** The setup checklist's pure parts (GET /api/setup-items, server/setupitems.ts), tested in PhoneSetupTest. */
object Checklist {
    /** An item the person still has to do (or that runs): it gets I did it, Later and No. */
    fun open(state: String): Boolean = state == "todo" || state == "running"
    /** Done, skipped, declined or not here: muted. */
    fun muted(state: String): Boolean = state == "skipped" || state == "declined" || state == "na"
    /** Shown in the sheet: not an item this server cannot have (`na`, e.g. WhatsApp turned off), as on the web and the iPhone. */
    fun shown(state: String): Boolean = state != "na"
    /** Done of all items for the top bar's ring and "3/13", counted as the web does (web/setupItems.ts `progress`):
     *  not-applicable and turned-down items left out. */
    fun progress(states: List<String>): Pair<Int, Int> {
        val counted = states.filter { it != "na" && it != "declined" }
        return counted.count { it == "done" } to counted.size
    }
    /** A failed Cua Driver install on Windows (server/setupitems.ts `serverCuaState`): why, and when it tries again by itself. */
    fun cuaFailedLine(detail: String, retryAt: Long, now: Long = System.currentTimeMillis()): String =
        if (retryAt > now) tr(detail) + " " + tr("Dreamshift tries again on its own: {when}.", "when" to RemindTimes.text(retryAt, now)) else tr(detail)
}

/** The setup's progress as a small ring (the setup chat's top bar button; web `SetupRing`, iPhone `SetupRing`). */
@Composable
fun SetupRing(done: Int, total: Int, size: androidx.compose.ui.unit.Dp = 16.dp) {
    val p = LocalPalette.current
    val part = if (total > 0) (done.toFloat() / total).coerceAtMost(1f) else 0f
    androidx.compose.foundation.Canvas(Modifier.size(size)) {
        val w = 2.5.dp.toPx()
        val inset = w / 2 + 1.dp.toPx()
        val arc = androidx.compose.ui.geometry.Size(this.size.width - inset * 2, this.size.height - inset * 2)
        val at = androidx.compose.ui.geometry.Offset(inset, inset)
        drawArc(p.line, 0f, 360f, false, at, arc, style = androidx.compose.ui.graphics.drawscope.Stroke(w))
        drawArc(p.live, -90f, 360f * part, false, at, arc, style = androidx.compose.ui.graphics.drawscope.Stroke(w, cap = androidx.compose.ui.graphics.StrokeCap.Round))
    }
}

/**
 * The setup session's checklist in its chat (docs/phone-setup.md): a top bar action "Setup (n)" when this chat is the
 * setup task (`setupTask` of GET /api/setup-items), opening a sheet with every item: I did it, Later, No, and for items
 * only a computer can do (`phone`) the reason with a join code for the desktop app (POST /api/mesh/join).
 */
@Composable
fun SetupChecklistButton(api: Api, taskId: String) {
    var page by remember { mutableStateOf<JsonObject?>(null) }
    var open by remember { mutableStateOf(false) }
    suspend fun load() { runCatching { Onboarding.parse(api.call("/api/setup-items")) }.onSuccess { page = it } }
    LaunchedEffect(taskId) { while (true) { load(); delay(if (open) 5_000 else 30_000) } }
    val pg = page ?: return
    if (pg.str("setupTask") != taskId) return
    val n = pg["open"]?.let { runCatching { (it as kotlinx.serialization.json.JsonPrimitive).content.toInt() }.getOrNull() } ?: 0
    // A ring and "3/13", like the web's top bar button; the label says how many are open.
    val (done, total) = Checklist.progress(pg.objs("items").map { it.str("state") })
    val label = if (n > 0) tr("Setup · {n} open", "n" to n) else tr("Setup")
    TextButton(onClick = { open = true }, modifier = Modifier.semantics { contentDescription = label }) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            SetupRing(done, total)
            Text("$done/$total", style = MaterialTheme.typography.labelLarge.copy(fontFeatureSettings = "tnum"))
        }
    }
    if (open) ChecklistSheet(api, pg, reload = { load() }) { open = false }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChecklistSheet(api: Api, page: JsonObject, reload: suspend () -> Unit, onDismiss: () -> Unit) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    fun act(id: String, action: String) {
        busy = id; error = null
        scope.launch {
            runCatching { api.call("/api/setup-items/" + java.net.URLEncoder.encode(id, "UTF-8"), "POST", mapOf("action" to action)) }.onFailure { error = it.message }
            reload()
            busy = null
        }
    }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = p.bg) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).navigationBarsPadding(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(tr("Setup"), style = MaterialTheme.typography.titleLarge, color = p.ink, fontWeight = FontWeight.SemiBold)
            error?.let { Text(it, color = p.danger) }
            page.objs("items").filter { Checklist.shown(it.str("state")) }.forEachIndexed { i, item ->
                if (i > 0) HorizontalDivider(color = p.line)
                Item(api, item, busy == item.str("id"), ::act)
            }
            Box(Modifier.size(12.dp))
        }
    }
}

@Composable
private fun Item(api: Api, item: JsonObject, busy: Boolean, act: (String, String) -> Unit) {
    val p = LocalPalette.current
    val id = item.str("id")
    val state = item.str("state")
    val muted = Checklist.muted(state)
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        IconLabel(icon = {
            val kind = when (state) {
                "done" -> StatusKind.DONE
                "running" -> StatusKind.WORKING
                "todo" -> StatusKind.TODO
                else -> StatusKind.LATER
            }
            StatusMark(kind, label = when (kind) {
                    StatusKind.DONE -> tr("Done")
                    StatusKind.WORKING -> tr("Working")
                    StatusKind.LATER -> tr("Later")
                    else -> tr("Open##state")
                })
        }, gap = 10.dp, fill = true) {
            Text(tr(item.str("title")), color = if (muted || state == "done") p.inkFaint else p.ink, fontWeight = FontWeight.Medium)
        }
        item.str("about").takeIf { it.isNotEmpty() }?.let { Text(tr(it), color = p.inkMuted, style = MaterialTheme.typography.bodySmall) }
        val retryAt = (item["retryAt"] as? JsonPrimitive)?.doubleOrNull?.toLong()
        if (state == "todo" && retryAt != null && item.str("detail").isNotEmpty()) {
            Text(Checklist.cuaFailedLine(item.str("detail"), retryAt), color = p.inkMuted, style = MaterialTheme.typography.bodySmall)
        }
        item.str("phone").takeIf { it.isNotEmpty() && Checklist.open(state) }?.let { why -> ComputerCode(api, why) }
        if (Checklist.open(state)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                OutlinedButton(onClick = { act(id, "done") }, enabled = !busy) { Text(tr("I did it")) }
                TextButton(onClick = { act(id, "skip") }, enabled = !busy) { Text(tr("Later")) }
                TextButton(onClick = { act(id, "decline") }, enabled = !busy) { Text(tr("No")) }
                if (busy) ShimmerMark(size = 16.dp)
            }
        } else if (state == "skipped" || state == "declined") {
            TextButton(onClick = { act(id, "unskip") }, enabled = !busy) { Text(tr("Back to the list")) }
        }
    }
}

/** An item only a computer can do: why, and a join code for the desktop app there. */
@Composable
private fun ComputerCode(api: Api, why: String) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    val clip = LocalClipboardManager.current
    var code by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(false) }
    WarnBox {
        Text(tr(why), color = p.ink)
        val c = code
        if (c == null) {
            OutlinedButton(onClick = {
                loading = true; error = null
                scope.launch { runCatching { api.meshJoin("desktop") }.onSuccess { code = it.code }.onFailure { error = it.message }; loading = false }
            }, enabled = !loading) { Text(if (loading) tr("Making a code…") else tr("Show a computer code")) }
        } else {
            val qr = remember(c) { qrBitmap(c) }
            Image(qr.asImageBitmap(), tr("Invite link for the Dreamshift network"), Modifier.size(200.dp), filterQuality = FilterQuality.None)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = { clip.setText(AnnotatedString(c)) }) { Text(tr("Copy the code")) }
                Text(tr("Valid 30 minutes"), color = p.inkFaint, style = MaterialTheme.typography.bodySmall)
            }
        }
        error?.let { Text(it, color = p.danger) }
    }
}
