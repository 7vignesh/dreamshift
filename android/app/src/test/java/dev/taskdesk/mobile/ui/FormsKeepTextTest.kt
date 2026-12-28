package dev.taskdesk.mobile.ui

import android.net.Uri
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.core.app.ActivityOptionsCompat
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class)
class FormsKeepTextTest {
    @get:Rule
    val compose = createComposeRule()

    /** The activity is recreated (a theme or language change, or Android ending the app in the background): what is
     *  typed in a new to-do stays. Turning the phone keeps the activity (RotateKeepsActivityTest). */
    @Test
    fun aNewTodoKeepsItsTextWhenThePhoneTurns() {
        val turn = StateRestorationTester(compose)
        val actions = TodoActions(save = { _, _, _, _, _, _ -> }, tick = {}, delete = {}, openTask = {}, editGroup = { _, _, _ -> })
        turn.setContent { TodosScreen(emptyList(), emptyList(), offline = false, error = null, actions = actions) }
        compose.onNodeWithContentDescription("New to-do").performClick()
        compose.onNode(hasSetTextAction() and hasText("To-do")).performTextInput("Call the bank")
        turn.emulateSavedInstanceStateRestore()
        compose.onNode(hasSetTextAction() and hasText("Call the bank")).assertExists()
    }

    /** The file picked for a new chat stays too. */
    @Test
    fun aNewChatKeepsItsFileWhenThePhoneTurns() {
        val picker = object : ActivityResultRegistryOwner {
            override val activityResultRegistry = object : ActivityResultRegistry() {
                override fun <I, O> onLaunch(requestCode: Int, contract: ActivityResultContract<I, O>, input: I, options: ActivityOptionsCompat?) {
                    dispatchResult(requestCode, listOf(Uri.parse("content://files/plan.pdf")))
                }
            }
        }
        val turn = StateRestorationTester(compose)
        turn.setContent {
            CompositionLocalProvider(LocalActivityResultRegistryOwner provides picker) {
                NewTaskScreen(emptyList(), emptyList(), emptyList(), emptyList(), emptyList(), {}, false, null, false, false, null, onBack = { _, _ -> }, onDictate = { _, _ -> }, onStart = {})
            }
        }
        compose.onNodeWithContentDescription("Attach").performClick()
        compose.onNodeWithText("File").performClick()
        compose.onNodeWithText("plan.pdf").assertExists()
        turn.emulateSavedInstanceStateRestore()
        compose.onNodeWithText("plan.pdf").assertExists()
    }

    /** So does the schedule picked for a new scheduled chat, else it runs only once. */
    @Test
    fun aNewScheduledChatKeepsItsRepeatWhenThePhoneTurns() {
        val turn = StateRestorationTester(compose)
        turn.setContent {
            NewTaskScreen(emptyList(), emptyList(), emptyList(), emptyList(), emptyList(), {}, false, null, false, false, null, onBack = { _, _ -> }, onDictate = { _, _ -> }, onStart = {}, startRepeat = true)
        }
        compose.onNodeWithText("Every weekday 9:00").performClick()
        compose.onNodeWithText("Every day").performSemanticsAction(SemanticsActions.OnClick)
        compose.onNodeWithText("Done").performSemanticsAction(SemanticsActions.OnClick)
        compose.onNodeWithText("Every day 9:00").assertExists()
        turn.emulateSavedInstanceStateRestore()
        compose.onNodeWithText("Every day 9:00").assertExists()
    }

    /** The form for a new webhook stays open, with what is typed. */
    @Test
    fun aNewWebhookKeepsItsFormWhenThePhoneTurns() {
        val turn = StateRestorationTester(compose)
        turn.setContent { WebhooksPage({ _, _, _ -> "{}" }, offline = false, onBack = {}) }
        compose.onNodeWithText("New webhook").performScrollTo().performClick()
        compose.onNode(hasSetTextAction() and hasText("Name")).performScrollTo().performTextInput("GitHub CI")
        turn.emulateSavedInstanceStateRestore()
        compose.onNode(hasSetTextAction() and hasText("GitHub CI")).assertExists()
    }

    /** A memory note stays open with its text too. */
    @Test
    fun aNewMemoryNoteKeepsItsTextWhenThePhoneTurns() {
        val turn = StateRestorationTester(compose)
        turn.setContent { MemoryPage({ _, _, _ -> "{}" }, offline = false, onBack = {}) }
        compose.onNodeWithText("Add note").performClick()
        compose.onNode(hasSetTextAction() and hasText("Text")).performScrollTo().performTextInput("Reports go out on Fridays")
        turn.emulateSavedInstanceStateRestore()
        compose.onNode(hasSetTextAction() and hasText("Reports go out on Fridays")).assertExists()
    }

    /** A new project's form stays open with its name when the activity is made again (saved state). */
    @Test
    fun aNewProjectKeepsItsNameOverARecreation() {
        val turn = StateRestorationTester(compose)
        turn.setContent {
            NewTaskScreen(emptyList(), emptyList(), emptyList(), emptyList(), emptyList(), {}, false, null, false, false, null, onBack = { _, _ -> }, onDictate = { _, _ -> }, onStart = {},
                onCreateProject = { _, _, _, _, _ -> null })
        }
        compose.onNodeWithText("No project").performClick()
        compose.onNodeWithText("New project…").performClick()
        compose.onNode(hasSetTextAction() and hasText("Project name")).performTextInput("Taxes 2026")
        turn.emulateSavedInstanceStateRestore()
        compose.onNode(hasSetTextAction() and hasText("Taxes 2026")).assertExists()
    }
}
