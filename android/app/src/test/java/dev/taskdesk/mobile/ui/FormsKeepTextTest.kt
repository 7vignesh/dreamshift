package dev.taskdesk.mobile.ui

import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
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

    /** Turning the phone restarts the activity: what is typed in a new to-do stays. */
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
}
