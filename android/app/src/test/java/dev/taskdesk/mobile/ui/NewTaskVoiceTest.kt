package dev.taskdesk.mobile.ui

import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import dev.taskdesk.mobile.RecordOwner
import dev.taskdesk.mobile.Store
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAudioRecord
import org.robolectric.shadows.ShadowSpeechRecognizer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class)
class NewTaskVoiceTest {
    @get:Rule
    val compose = createComposeRule()

    @After
    fun endRecording() = Recordings.cancel()

    /** Send voice message never drops the schedule: it says why the chat does not start, and Start sends the words with it (#7521). */
    @Test
    fun aVoiceMessageDoesNotStartAChatThatRepeats() {
        val heard = CountDownLatch(2)
        ShadowAudioRecord.setSourceProvider {
            object : ShadowAudioRecord.AudioRecordSource {
                override fun readInByteArray(audioData: ByteArray, offsetInBytes: Int, sizeInBytes: Int, isBlocking: Boolean): Int {
                    heard.countDown()
                    if (heard.count > 0) return sizeInBytes
                    Thread.sleep(10)
                    return 0
                }
            }
        }
        ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(false) // no live preview
        val started = mutableListOf<NewTask>()
        var written: (String) -> Unit = {}
        compose.setContent {
            NewTaskScreen(emptyList(), emptyList(), emptyList(), emptyList(), emptyList(), {}, false, null, false, true, Store.Shared("Every morning:", emptyList()), onBack = { _, _ -> }, onDictate = { _, done -> written = done }, onStart = { started += it }, startRepeat = true)
        }
        compose.runOnIdle { Recordings.start(RuntimeEnvironment.getApplication(), RecordOwner.NEW_TASK) }
        assertTrue(heard.await(5, TimeUnit.SECONDS))

        compose.onNodeWithContentDescription("Send voice message").performClick()
        val why = compose.onNodeWithText("A chat that repeats needs written words: wait for the dictated text, or turn Repeat off.")
        why.assertExists()
        compose.onNodeWithText("Start").assertIsNotEnabled()
        assertEquals(emptyList<NewTask>(), started)

        compose.runOnIdle { written("summarize my unread mail") }
        why.assertDoesNotExist()
        compose.onNodeWithText("Start").performScrollTo().performClick()
        assertEquals("Every morning: summarize my unread mail" to "0 9 * * 1-5", started.single().let { it.prompt to it.repeatCron })
    }
}
