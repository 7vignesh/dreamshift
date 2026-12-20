package dev.taskdesk.mobile.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.taskdesk.mobile.api.json
import dev.taskdesk.mobile.tr
import dev.taskdesk.mobile.vault.VaultModel
import kotlinx.serialization.Serializable

/** One password manager's guide (server/pwguides.ts): English texts from the server, translated by `tr`. */
@Serializable
data class PwConnectGuide(val manager: String, val needs: List<String> = emptyList(), val steps: List<String> = emptyList(), val pitfalls: List<String> = emptyList(), val links: List<GuideLink> = emptyList()) {
    @Serializable data class GuideLink(val label: String, val url: String)
}
/** CI screenshots only (scripts/android-shots.sh): `--es demoPwConnect <manager>` opens that Connect dialog on Settings ›
 *  Passwords and keys, `--ez demoPwGuide true` with its Step by step open. Set by MainActivity from the intent. */
object ConnectGuideShot { @Volatile var manager: String? = null; @Volatile var open = false }

@Serializable private data class GuidesPage(val connectGuides: Guides? = null) { @Serializable data class Guides(val managers: List<PwConnectGuide> = emptyList()) }

/**
 * "Step by step" in the Connect dialogs (the web's ConnectSteps, the iPhone's ConnectGuideSection): closed at first;
 * what you need, the steps in their order, what goes wrong and the help links. Loads the guide from GET /api/passwords
 * (shimmer while it loads); nothing when the server has none (an older server).
 */
@Composable
fun ConnectGuide(vm: VaultModel, manager: String) {
    val p = LocalPalette.current
    val uri = LocalUriHandler.current
    var loading by remember { mutableStateOf(true) }
    var guide by remember { mutableStateOf<PwConnectGuide?>(null) }
    var open by remember { mutableStateOf(ConnectGuideShot.open) }
    LaunchedEffect(manager) {
        guide = runCatching { json.decodeFromString(GuidesPage.serializer(), vm.raw("/api/passwords")).connectGuides?.managers?.firstOrNull { it.manager == manager } }.getOrNull()
        loading = false
    }
    if (loading) { ShimmerText(tr("Step by step")); return }
    val g = guide ?: return
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(Modifier.clickable { open = !open }.padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(if (open) Icons.Filled.KeyboardArrowDown else Icons.AutoMirrored.Filled.KeyboardArrowRight, null, Modifier.size(20.dp), tint = p.inkMuted)
            Text(tr("Step by step"), style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold)
        }
        if (open) {
            Text(tr("You need"), style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold)
            // Plain Text, never HelpText: HelpText folds a long line into its first sentence and an info button,
            // and every step and pitfall here has to be read in full.
            val small = MaterialTheme.typography.bodySmall
            g.needs.forEach { Text("• " + tr(it), style = small, color = p.ink) } // i18n-ignore: bullet
            g.steps.forEachIndexed { i, s -> Text("${i + 1}. " + tr(s), style = small, color = p.ink) } // i18n-ignore: step number
            Text(tr("If something goes wrong"), style = small, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 4.dp))
            g.pitfalls.forEach { Text("• " + tr(it), style = small, color = p.inkMuted) } // i18n-ignore: bullet
            g.links.forEach { l -> TextButton(onClick = { uri.openUri(l.url) }) { Text(tr(l.label)) } }
        }
    }
}
