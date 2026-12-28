package dev.taskdesk.mobile

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import kotlinx.coroutines.flow.MutableStateFlow

/**
 * Where a web link opens (Settings › App › Links › Open links in), like ios/Dreamshift/InAppBrowser.swift: the default browser
 * (default), a Custom Tab over the app with an X at the top to close it again, the server browser's live view (only
 * where the server has one, like the web's), or Ask each time: a small chooser on every tap, as the web's link popup
 * (web/LinkChoice.tsx). Every link of a card and a message follows it (the root's `LocalUriHandler` in MainActivity);
 * holding a link chip on a card opens it another way once.
 */
object LinkOpening {
    const val BROWSER = "browser"
    const val APP = "app"
    const val ASK = "ask"
    const val SERVER = "server"
    val WHERE = listOf(BROWSER, APP, ASK, SERVER)

    /** The stored choice; one of [WHERE]. */
    val where = MutableStateFlow(BROWSER)
    /** In the app (a Custom Tab): kept with [where] for the callers that only know the phone's two. */
    val inApp = MutableStateFlow(false)
    /** Whether this server has a browser (MainActivity, from Store.hasBrowser). */
    val serverBrowser = MutableStateFlow(false)
    /** Opens a page in the server browser's live view (MainActivity sets it); true when it took it. */
    @Volatile var live: ((String) -> Boolean)? = null

    private fun prefs(ctx: Context) = ctx.getSharedPreferences("behavior", 0)

    /** The stored choice: the new key, else the Bool from before Ask each time and the server browser. */
    fun stored(whereKey: String?, inAppBefore: Boolean): String = whereKey?.takeIf { it in WHERE } ?: if (inAppBefore) APP else BROWSER

    /** What a tap does now: the server browser only where there is one. */
    fun current(w: String = where.value, hasServer: Boolean = serverBrowser.value): String = if (w == SERVER && !hasServer) BROWSER else w

    fun load(ctx: Context) {
        val p = prefs(ctx)
        where.value = stored(p.getString("linksOpenIn", null), p.getBoolean("linksInApp", false))
        inApp.value = where.value == APP
    }

    /** Keeps the old Bool too (true only for In the app), so an older build reads the same choice. */
    fun setWhere(ctx: Context, w: String) {
        where.value = w; inApp.value = w == APP
        prefs(ctx).edit().putString("linksOpenIn", w).putBoolean("linksInApp", w == APP).apply()
    }

    /**
     * Links of the server itself (NetLinks.kt: a share link, a task's files, and on the Dreamshift network a page on
     * another port or any page of the server) open in the app's preview, never in a browser that cannot reach them:
     * MainActivity sets this; it answers true when it took the link.
     */
    @Volatile var net: ((String) -> Boolean)? = null

    /** The link through [net] first: true when the app opened it itself. */
    fun openInApp(url: String): Boolean = net?.invoke(url) == true

    /** Opens a link the set way; links of the server go to the preview ([net]). */
    fun open(ctx: Context, url: String) = openAs(ctx, url, current())

    /** Opens a link one way (or `inApp` for once); only web pages go into a Custom Tab. */
    fun open(ctx: Context, url: String, inApp: Boolean) = openAs(ctx, url, if (inApp) APP else BROWSER)

    /** Opens a link one way: [BROWSER], [APP], [SERVER] (the live view) or [ASK] (a chooser). */
    fun openAs(ctx: Context, url: String, w: String) {
        if (openInApp(url)) return
        if (SettingsRules.isWeb(url)) {
            if (w == SERVER && serverBrowser.value && live?.invoke(url) == true) return
            if (w == ASK && ctx is Activity) return ask(ctx, url)
        }
        val inApp = w == APP
        val i = Intent(Intent.ACTION_VIEW, Uri.parse(url))
        if (inApp && SettingsRules.isWeb(url)) {
            // The Custom Tabs protocol without the library: the session extra (a null binder) asks the browser for a tab
            // over this app; a browser without Custom Tabs simply opens the page.
            i.putExtras(Bundle().apply { putBinder("android.support.customtabs.extra.SESSION", null) })
            i.putExtra("android.support.customtabs.extra.SHARE_MENU_ITEM", true)
        }
        if (ctx !is Activity) i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { ctx.startActivity(i) }
    }

    /** Ask each time: where this link opens, the server browser only where there is one. */
    private fun ask(a: Activity, url: String) {
        val choices = listOfNotNull(if (serverBrowser.value) SERVER else null, APP, BROWSER)
        val labels = choices.map { when (it) { SERVER -> tr("Server browser"); APP -> tr("In the app"); else -> tr("In your browser") } }
        runCatching {
            android.app.AlertDialog.Builder(AppTheme.dialogContext(a))
                .setTitle(tr("Open link"))
                .setItems(labels.toTypedArray()) { _, i -> openAs(a, url, choices[i]) }
                .setNegativeButton(tr("Cancel"), null)
                .show()
        }
    }
}
