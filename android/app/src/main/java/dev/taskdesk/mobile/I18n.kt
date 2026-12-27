package dev.taskdesk.mobile

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive

// The app's language, the same per-person setting the web uses (`language` in /api/me, web/i18n.ts): English, German, Spanish or French.
// English text is the key; each language lives in assets/i18n/<lang>-*.json (one file per area, merged at start).
// Call tr("Settings") for every text a person reads; tr("Hi {name}", "name" to n) fills {marks}.
// A key may carry a context after "##" when one English word needs two translations: tr("Archive##verb").
// scripts/i18n-phone-scan.mjs lists text that does not go through tr(); web/i18n-phone.test.ts runs it.
// tr() reads Compose state, so a language change draws every screen again.

enum class Lang(val code: String, val native: String) {
    EN("en", "English"),
    DE("de", "Deutsch"),
    ES("es", "Español"),
    FR("fr", "Français"),
}

object I18n {
    private const val KEY = "taskdesk-lang"
    var lang by mutableStateOf(Lang.EN)
        private set
    var dicts: Map<Lang, Map<String, String>> = emptyMap()
        private set
    val german: Map<String, String> get() = dicts[Lang.DE].orEmpty()
    val spanish: Map<String, String> get() = dicts[Lang.ES].orEmpty()
    val french: Map<String, String> get() = dicts[Lang.FR].orEmpty()

    /** At start: the saved language and every assets/i18n/<lang>-*.json. */
    fun init(ctx: Context) {
        val prefs = ctx.getSharedPreferences("i18n", Context.MODE_PRIVATE)
        lang = langOf(prefs.getString(KEY, null))
        val all = ctx.assets.list("i18n").orEmpty()
        fun load(prefix: String): Map<String, String> =
            all.filter { it.startsWith(prefix) && it.endsWith(".json") }
                .fold(mutableMapOf()) { acc, f -> acc.apply { putAll(parse(ctx.assets.open("i18n/$f").bufferedReader().use { it.readText() })) } }
        dicts = mapOf(
            Lang.DE to load("de-"),
            Lang.ES to load("es-"),
            Lang.FR to load("fr-"),
        )
    }

    /** The language from the server (/api/me) or the person's pick in Settings › App › Language. */
    fun set(ctx: Context, code: String?) {
        val next = langOf(code)
        ctx.getSharedPreferences("i18n", Context.MODE_PRIVATE).edit().putString(KEY, next.code).apply()
        if (next != lang) lang = next
    }

    fun langOf(code: String?): Lang = Lang.entries.firstOrNull { it.code == code } ?: Lang.EN

    /** One dictionary file: {"English": "Translation", …}. */
    fun parse(text: String): Map<String, String> =
        (Json.parseToJsonElement(text) as JsonObject).mapValues { it.value.jsonPrimitive.content }

    /** The locale for dates and numbers in the app's language. */
    val locale: java.util.Locale get() = localeOf(lang)

    /** The locale for dates and numbers in `lang` (DateText takes the language for its tests). */
    fun localeOf(lang: Lang): java.util.Locale = when (lang) {
        Lang.DE -> java.util.Locale.GERMANY
        Lang.ES -> java.util.Locale.forLanguageTag("es-ES")
        Lang.FR -> java.util.Locale.FRANCE
        Lang.EN -> java.util.Locale.UK
    }
}

/** The English part of a key ("Archive##verb" → "Archive"). */
fun englishOf(key: String): String = key.substringBefore("##")

/** Pure: the text of `key` in `lang` with its {marks} filled (tested in I18nTest). */
fun translate(lang: Lang, key: String, dict: Map<String, String>, vararg vars: Pair<String, Any?>): String {
    var text = if (lang != Lang.EN) dict[key] ?: englishOf(key) else englishOf(key)
    for ((k, v) in vars) text = text.replace("{$k}", v.toString())
    return text
}

/** The text of `key` in the app's language, with its {marks} filled. */
fun tr(key: String, vararg vars: Pair<String, Any?>): String = translate(I18n.lang, key, I18n.dicts[I18n.lang].orEmpty(), *vars)

/** A count in words: `one` for exactly 1, else `other`, both keys for tr() with {n} filled ("1 login" / "{n} logins").
 *  Every count goes through it instead of an `== 1` branch, so no text says "1 logins" (iPhone: plural() in I18n.swift;
 *  scripts/i18n-phone-scan.mjs reads both keys). */
fun plural(one: String, other: String, n: Number, vararg vars: Pair<String, Any?>): String =
    tr(if (n.toDouble() == 1.0) one else other, "n" to n, *vars)
