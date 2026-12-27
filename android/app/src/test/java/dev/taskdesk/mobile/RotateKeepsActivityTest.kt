package dev.taskdesk.mobile

import android.content.ComponentName
import android.content.pm.ActivityInfo
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** Turning the phone, unfolding it or resizing its window keeps MainActivity (the merged manifest's configChanges): what
 *  the person typed, attached or opened stays on every screen, not only on forms that save their state. A hardware
 *  keyboard still restarts it, so PhoneKeys.connected reads a fresh configuration. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class)
class RotateKeepsActivityTest {
    private fun configChanges(): Int {
        val app = RuntimeEnvironment.getApplication()
        return app.packageManager.getActivityInfo(ComponentName(app, MainActivity::class.java), 0).configChanges
    }

    @Test
    fun turningOrResizingKeepsTheActivity() {
        val kept = ActivityInfo.CONFIG_ORIENTATION or ActivityInfo.CONFIG_SCREEN_SIZE or ActivityInfo.CONFIG_SCREEN_LAYOUT or ActivityInfo.CONFIG_SMALLEST_SCREEN_SIZE
        assertEquals(kept, configChanges() and kept)
    }

    @Test
    fun aHardwareKeyboardStillRestartsIt() {
        assertEquals(0, configChanges() and (ActivityInfo.CONFIG_KEYBOARD or ActivityInfo.CONFIG_KEYBOARD_HIDDEN))
    }
}
