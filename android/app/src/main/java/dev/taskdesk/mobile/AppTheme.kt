package dev.taskdesk.mobile

import android.content.Context
import android.content.res.Configuration
import kotlinx.coroutines.flow.MutableStateFlow

/** Light, dark or the system's look (Settings › App › Appearance; this device). */
object AppTheme {
    const val SYSTEM = "system"
    const val LIGHT = "light"
    const val DARK = "dark"

    val mode = MutableStateFlow(SYSTEM)

    fun normalize(raw: String?): String = when (raw) {
        LIGHT, DARK -> raw
        else -> SYSTEM
    }

    fun isDark(pref: String, systemDark: Boolean): Boolean = when (pref) {
        LIGHT -> false
        DARK -> true
        else -> systemDark
    }

    /** Whether the app draws dark right now, outside Compose (the window before the first frame, Android's own dialogs). */
    fun isDarkNow(ctx: Context): Boolean =
        isDark(mode.value, (ctx.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES)

    /** A context for Android's own dialogs (date and time pickers, a choice list) in the look the app draws. MainActivity
     *  keeps itself over a light/dark switch (configChanges uiMode), so its XML theme can still be the old look, and
     *  Settings › App › Appearance can differ from the system. */
    fun dialogContext(ctx: Context): Context = android.view.ContextThemeWrapper(
        ctx, if (isDarkNow(ctx)) android.R.style.Theme_Material_NoActionBar else android.R.style.Theme_Material_Light_NoActionBar,
    )

    private fun prefs(ctx: Context) = ctx.applicationContext.getSharedPreferences("behavior", 0)
    fun load(ctx: Context) { mode.value = normalize(prefs(ctx).getString("theme", null)) }
    fun set(ctx: Context, value: String) {
        val next = normalize(value)
        mode.value = next
        val edit = prefs(ctx).edit()
        if (next == SYSTEM) edit.remove("theme") else edit.putString("theme", next)
        edit.apply()
    }
}
