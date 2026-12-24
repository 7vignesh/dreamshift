package dev.taskdesk.mobile.vault

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import androidx.activity.result.ActivityResultLauncher
import androidx.annotation.VisibleForTesting
import androidx.core.content.ContextCompat
import com.google.android.gms.auth.api.phone.SmsRetriever
import com.google.android.gms.common.api.CommonStatusCodes
import com.google.android.gms.common.api.Status
import kotlinx.coroutines.flow.MutableStateFlow

/** The likeliest code in an SMS (ios SMSCode.extract, tested in SmsCodeTest with the same cases). */
object SmsCode {
    private const val NUM = """(\d{3,4}[ -]\d{3,4}|\d{4,8})"""
    private val key = Regex("""(?i)(?<!\p{L})(\p{L}*code|(?:sms|m|push|i|chip|photo)?tan|(?:e|m)?pin|passcode|kennwort|bestätigung\p{L}*|best\.-?code|verification|sicherheitscode|einmal\p{L}*)(?!\p{L})\D{0,40}?$NUM""")
    private val alone = Regex("""(?<![\d.,:/+€$])(?<!\d[ -])$NUM(?![\d.,:/€$%])(?![ -]\d)""")

    /** Digits (4–8, also "123 456" / "123-456") right after a word like Code, TAN or Bestätigung; else the first such
     *  number that is no date, amount or phone number. */
    fun extract(text: String): String? {
        val t = text.replace(' ', ' ')
        key.find(t)?.let { m -> return clean(m.groupValues[2]) }
        for (m in alone.findAll(t)) {
            val c = clean(m.groupValues[1])
            if (c.length in 4..8) return c
        }
        return null
    }

    fun clean(s: String) = s.filter { it.isLetterOrDigit() }
}

/** A code from an SMS the person let the app read (SMS User Consent), on this phone only, for 10 minutes. */
data class KeptCode(val code: String, val sender: String?, val at: Long, val snippet: String? = null)

/**
 * SMS codes for agents (server/smscode.ts, tool `sms_code`). Android has no Shortcuts automation, but Google Play
 * services' SMS User Consent API: while a request for a code is open and the app is in front, it listens for the
 * next SMS (5 minutes); when one comes, Android asks the person once whether Dreamshift may read that one message.
 * Only on Allow does the app see it, keeps the code here (never on disk) and puts it into the request's field; it goes
 * to Dreamshift only with the approval (`/api/vault/sms/<id>/approve`). Without Play services the field is typed.
 */
object SmsConsent {
    private const val KEEP_MS = 10 * 60_000L
    val kept = MutableStateFlow<List<KeptCode>>(emptyList())
    private var receiver: BroadcastReceiver? = null
    private var activeLauncher: ActivityResultLauncher<Intent>? = null
    private var listeningUntil = 0L

    private val firstSeen = mutableMapOf<String, Long>()
    /** When this phone first showed the request (its own clock, never the server's). */
    @Synchronized fun seen(id: String): Long = firstSeen.getOrPut(id) { System.currentTimeMillis() }

    /** The newest code that came after the request showed here: an older SMS (another bank's TAN) never fills it. */
    fun newest(after: Long, now: Long = System.currentTimeMillis()): KeptCode? =
        kept.value.filter { now - it.at < KEEP_MS && it.at >= after }.maxByOrNull { it.at }

    fun remove(code: String) { kept.value = kept.value.filter { it.code != code } }

    /** Binds the active Activity's consent launcher so a recreated Activity receives incoming consent prompts. */
    fun attach(launcher: ActivityResultLauncher<Intent>) {
        activeLauncher = launcher
    }

    /** Clears the launcher when its Activity is destroyed so the Activity is not retained. */
    fun detach(launcher: ActivityResultLauncher<Intent>) {
        if (activeLauncher === launcher) activeLauncher = null
    }

    /** Listens for the next SMS (Android asks before the app may read it). Safe to call again while it listens. */
    fun listen(ctx: Context) {
        val now = System.currentTimeMillis()
        if (now < listeningUntil) return
        val app = ctx.applicationContext
        runCatching {
            SmsRetriever.getClient(app).startSmsUserConsent(null)
            listeningUntil = now + 4 * 60_000L
            if (receiver == null) {
                val r = object : BroadcastReceiver() {
                    override fun onReceive(c: Context, intent: Intent) {
                        if (intent.action != SmsRetriever.SMS_RETRIEVED_ACTION) return
                        listeningUntil = 0L
                        val extras = intent.extras ?: return
                        @Suppress("DEPRECATION") val status = extras.get(SmsRetriever.EXTRA_STATUS) as? Status ?: return
                        if (status.statusCode != CommonStatusCodes.SUCCESS) return
                        @Suppress("DEPRECATION") val consent = extras.getParcelable<Intent>(SmsRetriever.EXTRA_CONSENT_INTENT) ?: return
                        // Only Play services' own consent screen (never an intent another app could slip in).
                        val target = consent.resolveActivity(c.packageManager)
                        if (target == null || target.packageName != "com.google.android.gms") return
                        consent.flags = consent.flags and (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION).inv()
                        activeLauncher?.let { runCatching { it.launch(consent) } }
                    }
                }
                ContextCompat.registerReceiver(app, r, IntentFilter(SmsRetriever.SMS_RETRIEVED_ACTION), SmsRetriever.SEND_PERMISSION, null, ContextCompat.RECEIVER_EXPORTED)
                receiver = r
            }
        }
    }

    /** The consent screen's answer: the one message the person allowed. */
    fun result(resultCode: Int, data: Intent?) {
        if (resultCode != Activity.RESULT_OK) return
        val message = data?.getStringExtra(SmsRetriever.EXTRA_SMS_MESSAGE) ?: return
        val code = SmsCode.extract(message) ?: return
        val now = System.currentTimeMillis()
        // The start of the message stands in for the sender (the consent API does not give it).
        val snippet = message.replace(Regex("\\s+"), " ").trim().take(70)
        kept.value = (listOf(KeptCode(code, null, now, snippet)) + kept.value.filter { now - it.at < KEEP_MS }).take(5)
    }

    /** Play services can listen on this phone. */
    fun available(ctx: Context): Boolean = Build.VERSION.SDK_INT >= 28 &&
        runCatching { ctx.packageManager.getPackageInfo("com.google.android.gms", 0); true }.getOrDefault(false)

    @VisibleForTesting
    internal fun reset(ctx: Context) {
        receiver?.let { runCatching { ctx.applicationContext.unregisterReceiver(it) } }
        receiver = null
        activeLauncher = null
        listeningUntil = 0L
    }
}
