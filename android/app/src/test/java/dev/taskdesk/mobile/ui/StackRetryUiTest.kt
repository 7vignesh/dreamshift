package dev.taskdesk.mobile.ui

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import dev.taskdesk.mobile.Stacks
import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.api.Option
import dev.taskdesk.mobile.api.StackCard
import dev.taskdesk.mobile.api.StackItem
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** A pick that fails comes back to its card as a retry (web Stack.tsx, #4524): its unticked items and the error stay. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class StackRetryUiTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun failedPickKeepsTheChecklistAndTheError() {
        var answer: ((Stacks.PickOutcome) -> Unit)? = null
        val stack = ChatEvent(
            id = "s1",
            kind = "stack",
            title = "Release",
            cards = listOf(
                StackCard(id = "c1", question = "Ship it?", items = listOf(StackItem("Docs"), StackItem("Changelog")), options = listOf(Option(label = "Ship"))),
                StackCard(id = "c2", question = "Tag it?", options = listOf(Option(label = "Tag"))),
            ),
        )
        val actions = StackActions(pick = { _, _, _, _, _, done -> answer = done }, undo = { _, _, done -> done(null, null) }, openUrl = {})
        compose.setContent { DreamshiftTheme { StackDockCard(stack, actions) } }
        compose.onAllNodes(isToggleable())[1].performClick()
        compose.onNodeWithText("Ship").performClick()
        // The next card is on screen while the pick is on its way; then it fails.
        compose.onNodeWithText("Tag it?", substring = true).assertIsDisplayed()
        compose.runOnIdle { answer!!(Stacks.PickOutcome.Failed("Network down")) }
        compose.onNodeWithText("Ship it?", substring = true).assertIsDisplayed()
        compose.onNodeWithText("Network down").assertIsDisplayed()
        compose.onAllNodes(isToggleable())[1].assertIsOff()
    }

    @Test
    fun failedWholeCardTextComesBackWithTheError() {
        var answer: ((Boolean, String?, Boolean) -> Unit)? = null
        var target: CardTarget? = null
        val stack = ChatEvent(
            id = "s1",
            kind = "stack",
            title = "Release",
            cards = listOf(
                StackCard(id = "c1", question = "Ship it?", items = listOf(StackItem("Docs"), StackItem("Changelog")), options = listOf(Option(label = "Ship"))),
                StackCard(id = "c2", question = "Tag it?", items = listOf(StackItem("Notes"), StackItem("Hash")), options = listOf(Option(label = "Tag"))),
            ),
        )
        val actions = StackActions(pick = { _, _, _, _, _, _ -> }, undo = { _, _, done -> done(null, null) }, openUrl = {}, ask = { _, _, _, _, done -> answer = done })
        val link = ComposerLink(target = { target }, set = { target = it }, takeDraft = { "" }, restoreDraft = {})
        compose.setContent { DreamshiftTheme { StackDockCard(stack, actions, link) } }
        compose.onNodeWithText("Question or instructions").performClick()
        compose.runOnIdle { target!!.send("Wait for the docs") {} }
        // The text answers the whole card, so the next one comes up while it is on its way; then it fails.
        compose.onNodeWithText("Tag it?", substring = true).assertIsDisplayed()
        // An item left out on the next card meanwhile does not come along: the card gets its own items back.
        compose.onAllNodes(isToggleable())[1].performClick()
        compose.runOnIdle { answer!!(false, "Network down", false) }
        compose.onNodeWithText("Ship it?", substring = true).assertIsDisplayed()
        compose.onNodeWithText("Network down").assertIsDisplayed()
        compose.onAllNodes(isToggleable())[1].assertIsOn()
    }
}
