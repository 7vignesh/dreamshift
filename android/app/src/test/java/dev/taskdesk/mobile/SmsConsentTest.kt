package dev.taskdesk.mobile

import android.content.ComponentName
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ActivityInfo
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.ActivityOptionsCompat
import com.google.android.gms.auth.api.phone.SmsRetriever
import com.google.android.gms.common.api.CommonStatusCodes
import com.google.android.gms.common.api.Status
import dev.taskdesk.mobile.vault.SmsConsent
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** SmsConsent must route prompts to the recreated Activity's launcher and drop destroyed launchers. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SmsConsentTest {
    private val gmsComponent = ComponentName("com.google.android.gms", "com.google.android.gms.auth.api.phone.ui.UserConsentPromptActivity")

    private class RecordingLauncher : ActivityResultLauncher<Intent>() {
        val launched = mutableListOf<Intent>()
        override fun launch(input: Intent, options: ActivityOptionsCompat?) { launched += input }
        override fun unregister() {}
        override val contract: ActivityResultContract<Intent, *> = ActivityResultContracts.StartActivityForResult()
    }

    @Before
    fun setUp() {
        val app = RuntimeEnvironment.getApplication()
        SmsConsent.reset(app)
        shadowOf(app).grantPermissions(SmsRetriever.SEND_PERMISSION)
        val pm = shadowOf(app.packageManager)
        pm.addOrUpdateActivity(ActivityInfo().apply {
            packageName = gmsComponent.packageName
            name = gmsComponent.className
        })
        pm.addIntentFilterForActivity(gmsComponent, IntentFilter("dev.taskdesk.test.SMS_CONSENT"))
    }

    @After
    fun tearDown() {
        SmsConsent.reset(RuntimeEnvironment.getApplication())
    }

    private fun sendConsentBroadcast() {
        val consent = Intent("dev.taskdesk.test.SMS_CONSENT").apply {
            component = gmsComponent
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        }
        val broadcast = Intent(SmsRetriever.SMS_RETRIEVED_ACTION).apply {
            putExtra(SmsRetriever.EXTRA_STATUS, Status(CommonStatusCodes.SUCCESS))
            putExtra(SmsRetriever.EXTRA_CONSENT_INTENT, consent)
        }
        RuntimeEnvironment.getApplication().sendBroadcast(broadcast)
        shadowOf(RuntimeEnvironment.getApplication().mainLooper).idle()
    }

    @Test
    fun `recreated activity gets consent prompts and an old detach keeps it active`() {
        val app = RuntimeEnvironment.getApplication()
        val first = RecordingLauncher()
        SmsConsent.attach(first)
        SmsConsent.listen(app)
        val second = RecordingLauncher()
        SmsConsent.attach(second)
        SmsConsent.detach(first) // the old activity's onDestroy runs after the new one attached

        sendConsentBroadcast()

        assertTrue(first.launched.isEmpty())
        val flags = second.launched.single().flags
        assertEquals(0, flags and (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION))
    }
}
