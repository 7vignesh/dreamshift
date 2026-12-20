package dev.taskdesk.mobile.setup

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import dev.taskdesk.mobile.ErrorLog
import dev.taskdesk.mobile.tr
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.util.TimeZone
import java.util.concurrent.TimeUnit

/**
 * "Create my server" on the phone (docs/phone-setup.md): the desktop app's own flow (electron/phonesetup.cjs with
 * createflow, cloudcreate, setupwatch, setupclaim) in one hidden WebView, loaded from the bundled
 * assets/phonesetup.bundle.js (scripts/phonesetup-bundle.mjs) and spoken to through electron/phoneloader.js's bridge:
 * the page posts JSON with `DreamshiftAndroid.post` (or the old `TaskdeskAndroid.post`, [SETUP_BRIDGES]), the app
 * answers with `TaskdeskPhone.receive`.
 *
 * App-wide, for the life of the process, not of a screen: a create that runs or a setup that is watched goes on while
 * the person moves around the app. Like vault/OnePassword.kt the page has no network of its own (every request of the
 * WebView is refused but its two files; the flow's calls go through `request`, https only, done here), no file
 * access and never navigates. The provider token lives only in the page's memory (the `token` action); the three
 * records `persist` names go into [SetupRecords]. Headers and bodies are never logged.
 */
/**
 * The names the setup page finds the app's bridge under: `DreamshiftAndroid`, and the old `TaskdeskAndroid` that
 * electron/phoneloader.js (bundled into assets/phonesetup.bundle.js) called before the rename.
 */
// Old name kept until 2027-06-30 (TaskdeskAndroid: a phoneloader.js bundle from before the rename still posts to it).
internal val SETUP_BRIDGES = listOf("DreamshiftAndroid", "TaskdeskAndroid")

object PhoneSetup {
    private const val HOST = "phonesetup.taskdesk.invalid"
    private const val BASE = "https://$HOST/"
    private const val BUNDLE = "phonesetup.bundle.js"
    private val main = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val json = Json { ignoreUnknownKeys = true }
    private val http = OkHttpClient.Builder()
        .connectTimeout(30, TimeUnit.SECONDS).readTimeout(30, TimeUnit.SECONDS).writeTimeout(30, TimeUnit.SECONDS)
        .followSslRedirects(false) // never from https to http
        .cache(null)
        .build()

    private var app: Context? = null
    private var web: WebView? = null
    private var ready = false
    /** Messages for the page before it said `ready`. */
    private val queue = mutableListOf<String>()
    /** The `start` sent with the next `ready` (the page loaded again after its renderer was gone). */
    private var startRaw: JsonObject? = null

    /** The create flow's model (createflow.cjs `view()`), null before the first one. */
    val model = MutableStateFlow<JsonObject?>(null)
    /** The setup watcher's view (setupclaim.cjs `viewOf`), null while nothing is watched. */
    val watch = MutableStateFlow<JsonObject?>(null)
    /** A join code of the new server is ready: the dialog asks before the phone connects. */
    val join = MutableStateFlow<JoinAsk?>(null)
    /** The last join offer was for a server this app created: the button's offer (askJoin) joins without asking too. */
    private var lastAuto = false
    /** The watch ended (`why` and the last view). */
    val end = MutableStateFlow<JsonObject?>(null)
    /** The setup texts for a server Dreamshift does not rent (S6–S9): `providers` (each with id, name, where, url, kind,
     *  field, plan, fw, more, steps, userData, prompt), `line` (the one command) and `prompt` (a coding agent's). */
    val texts = MutableStateFlow<JsonObject?>(null)
    /** The page's last error message (a broken action). */
    val error = MutableStateFlow<String?>(null)
    /** Counts up when the flow says the person left it (Back on the provider list, Cancel). */
    val leave = MutableStateFlow(0)
    /** A setup record is kept (the welcome screen's "Your server is being set up"). */
    private val _watching = MutableStateFlow(false)
    val watching: StateFlow<Boolean> = _watching

    /** `auto`: a server this app created (phonesetup.cjs `joinsAtOnce`) joins without asking. */
    data class JoinAsk(val code: String, val control: String, val ip: String, val auto: Boolean = false, val fromButton: Boolean = false) {
        override fun toString() = "JoinAsk($control, $ip)" // the code joins once: never in a log line
    }

    /** At process start: the app's context and whether a setup is kept. No web view yet (a push may start the
     *  process without a screen). */
    fun init(ctx: Context) {
        app = ctx.applicationContext
        _watching.value = SetupRecords.hasSetup(ctx)
    }

    /** When the app opens (MainActivity): a setup that was being watched goes on (its records are there). */
    fun resume() {
        if (_watching.value && web == null) open(null)
    }

    /** The watch view's join code (phase ready) asked for again after "Not now". */
    fun askJoin(view: JsonObject) {
        val j = view.obj("join") ?: return
        val code = j.str("code").takeIf { it.isNotEmpty() } ?: return
        join.value = JoinAsk(code, j.str("host"), view.obj("server")?.str("ip").orEmpty(), lastAuto, fromButton = true)
    }

    /** Opens the flow (the provider list, or `provider`'s token step); a setup that runs is watched again. */
    fun open(provider: String? = null) {
        val raw = buildJsonObject { if (provider != null) put("provider", provider) }
        onMain {
            error.value = null
            end.value = null
            startRaw = raw
            if (web == null) load() else if (ready) sendNow(startMessage(raw))
        }
    }

    /** S6–S9: one setup token watched (the one kept, if any) and its texts (`texts`). */
    fun startSetup() {
        onMain { error.value = null; end.value = null }
        send(buildJsonObject { put("type", "setupStart") })
    }

    /** One action of the screen (createflow.cjs `act`): provider {id}, next, region {id}, tier {id}, vps {id}, reload,
     *  create, forget {sure}, unforget, back, cancel. */
    fun act(action: String, params: Map<String, String> = emptyMap()) {
        send(buildJsonObject {
            put("type", "act"); put("action", action)
            put("params", JsonObject(params.mapValues { JsonPrimitive(it.value) }))
        })
    }

    /** The pasted provider token, once: it goes only into the page's memory. */
    fun token(text: String) {
        send(buildJsonObject { put("type", "act"); put("action", "token"); put("params", JsonObject(emptyMap())); put("token", text) })
    }

    /** The phone joined the new server (`joined`) or the person gave the setup up: the setup leaves the lists. */
    fun forget(joined: Boolean) {
        join.value = null
        end.value = null
        watch.value = null
        texts.value = null
        send(buildJsonObject { put("type", "forget"); put("joined", joined) })
    }

    /** The join dialog was answered with Not now. */
    fun dismissJoin() { join.value = null }

    private fun startMessage(raw: JsonObject): JsonObject {
        val ctx = app
        fun saved(k: String): JsonElement = ctx?.let { SetupRecords.read(it, k) }?.let { runCatching { json.parseToJsonElement(it) }.getOrNull() } ?: JsonNull
        return buildJsonObject {
            put("type", "start")
            put("saved", JsonObject(SetupRecords.KEYS.associateWith { saved(it) }))
            put("tz", TimeZone.getDefault().id)
            put("channel", "")
            put("raw", raw)
        }
    }

    private fun onMain(block: () -> Unit) { if (Looper.myLooper() == Looper.getMainLooper()) block() else main.post(block) }

    private fun send(msg: JsonObject) = onMain {
        if (web == null || !ready) { queue += msg.toString(); load() } else sendNow(msg)
    }

    private fun sendNow(msg: JsonObject) = sendText(msg.toString())

    private fun sendText(text: String) {
        web?.evaluateJavascript("TaskdeskPhone.receive(" + JSONObject.quote(text) + ")", null)
    }

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    private fun load() {
        val ctx = app ?: return
        if (web != null) return
        ready = false
        val w = runCatching { WebView(ctx) }.getOrElse { error.value = tr("This phone has no web view to run the setup in."); return }
        web = w
        w.settings.apply {
            javaScriptEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            domStorageEnabled = false
            cacheMode = WebSettings.LOAD_NO_CACHE
            setGeolocationEnabled(false)
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
        }
        Bridge().let { b -> SETUP_BRIDGES.forEach { w.addJavascriptInterface(b, it) } }
        w.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                val u = request.url
                if (u.scheme != "https" || u.host != HOST || request.method != "GET") return refused()
                return when (u.path.orEmpty().trimStart('/')) {
                    // No connection of its own (fetch, WebSocket, beacon): every call goes through the bridge.
                    "" -> WebResourceResponse("text/html", "utf-8", 200, "OK", mapOf("Content-Security-Policy" to "default-src 'none'; script-src $BASE 'unsafe-eval'"), ByteArrayInputStream("<!doctype html><html><body><script src=\"/$BUNDLE\"></script></body></html>".toByteArray())) // i18n-ignore: the page
                    BUNDLE -> runCatching { WebResourceResponse("text/javascript", "utf-8", ctx.assets.open(BUNDLE)) }.getOrElse { refused() }
                    else -> refused()
                }
            }
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                // Android ended the page (memory): load it again; `ready` sends `start` with the saved records.
                if (view === web) { web = null; ready = false; view.destroy(); main.post { load() } }
                return true
            }
        }
        w.loadUrl(BASE)
    }

    private fun refused() = WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0))) // i18n-ignore: HTTP

    /** One message of the page, on the main thread. */
    private fun receive(text: String) {
        val msg = runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return
        when (msg.str("type")) {
            "ready" -> {
                ready = true
                sendNow(startMessage(startRaw ?: JsonObject(emptyMap())))
                queue.toList().also { queue.clear() }.forEach(::sendText)
            }
            "model" -> model.value = msg.obj("model")
            "texts" -> texts.value = msg.obj("texts")
            "watch" -> { watch.value = msg.obj("view"); _watching.value = true }
            "join" -> {
                lastAuto = msg.bool("auto")
                join.value = JoinAsk(msg.str("code"), msg.str("control"), msg.str("ip"), lastAuto).takeIf { it.code.isNotEmpty() }
            }
            "end" -> {
                end.value = buildJsonObject { put("why", msg.str("why")); msg.obj("view")?.let { put("view", it) } }
                join.value = null
            }
            "persist" -> {
                val key = msg.str("key")
                val ctx = app ?: return
                if (key !in SetupRecords.KEYS) return
                val v = msg["value"]
                runCatching { SetupRecords.write(ctx, key, if (v == null || v is JsonNull) null else v.toString()) }
                    .onFailure { ErrorLog.add("Server setup: could not keep the $key record (${it.javaClass.simpleName})") }
                if (key == "setup") _watching.value = v != null && v !is JsonNull
            }
            "state" -> if (msg.bool("leave")) leave.value++
            "error" -> error.value = msg.str("message")
            "request" -> request(msg)
        }
    }

    /** A network call of the flow: https only, its method, headers and body, 30 s; the status and text back. */
    private fun request(msg: JsonObject) {
        val id = msg["id"]?.let { runCatching { it.jsonPrimitive.int }.getOrNull() } ?: return
        val url = msg.str("url")
        val method = msg.str("method").ifEmpty { "GET" }.uppercase()
        val headers = msg.obj("headers")?.mapValues { (it.value as? JsonPrimitive)?.content.orEmpty() }.orEmpty()
        val body = msg["body"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.content
        fun reply(build: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit) = onMain { sendNow(buildJsonObject { put("type", "reply"); put("id", id); build() }) }
        if (!PhoneSetupRules.httpsOnly(url) || method !in PhoneSetupRules.METHODS) {
            reply { put("error", tr("Only https addresses.")) }
            return
        }
        scope.launch {
            try {
                val type = headers.entries.firstOrNull { it.key.equals("content-type", true) }?.value?.toMediaTypeOrNull()
                val rb = if (PhoneSetupRules.hasBody(method)) (body ?: "").toRequestBody(type) else null
                val b = Request.Builder().url(url).method(method, rb).cacheControl(okhttp3.CacheControl.FORCE_NETWORK)
                for ((k, v) in headers) runCatching { b.header(k, v) }
                http.newCall(b.build()).execute().use { r ->
                    val text = r.body?.string().orEmpty()
                    reply { put("status", r.code); put("body", text) }
                }
            } catch (e: Exception) {
                // Only the kind of error: the message may name the address.
                ErrorLog.add("Server setup: a request got no answer (${e.javaClass.simpleName})")
                reply { put("error", tr("No answer from {host}.", "host" to (runCatching { java.net.URI(url).host }.getOrNull() ?: "?"))) }
            }
        }
    }

    private class Bridge {
        @JavascriptInterface
        fun post(text: String) { main.post { receive(text) } }
    }
}
