package dev.taskdesk.mobile.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.dp
import dev.taskdesk.mobile.RestartNotice
import dev.taskdesk.mobile.tr
import kotlinx.coroutines.delay

/**
 * The muted "Offline · view only" line of the lists and the chat. While the service restarts (it said so before it
 * stopped, RestartNotice) a calm "Updating your server…" with the shimmer of things that wait instead, for a few
 * minutes at most, like the iPhone's offline note and the web's connection bar.
 */
@Composable
fun OfflineLine() {
    val p = LocalPalette.current
    // Now and then again, so the calm text gives way to the plain line once the restart takes too long.
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(15_000)
            now = System.currentTimeMillis()
        }
    }
    val calm = RestartNotice.now(now)
    if (calm == null) {
        Text(tr("Offline · view only"), color = p.inkFaint, style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
        return
    }
    val title = if (calm == RestartNotice.Calm.UPDATE) tr("Updating your server…") else tr("Dreamshift is restarting…")
    val hint = tr("It is back in a moment; nothing is lost.")
    Column(Modifier.padding(horizontal = 16.dp, vertical = 4.dp).clearAndSetSemantics { contentDescription = "$title $hint" }) {
        ShimmerText(title, style = MaterialTheme.typography.labelMedium)
        Text(hint, color = p.inkFaint, style = MaterialTheme.typography.labelMedium)
    }
}
