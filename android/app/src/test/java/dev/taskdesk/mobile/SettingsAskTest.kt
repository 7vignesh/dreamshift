package dev.taskdesk.mobile

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.double
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** An agent's Settings page for its chat: every case of web/settingsask.cases.json (web/settingsask.test.ts and the iPhone's SettingsAskTests run them too). */
class SettingsAskTest {
    private val file = Json.parseToJsonElement(javaClass.classLoader!!.getResource("settingsask.cases.json")!!.readText()).jsonObject

    private fun str(o: JsonObject, k: String): String? = o[k]?.takeIf { it !is JsonNull }?.jsonPrimitive?.contentOrNull

    @Test
    fun pages() {
        val cases = file["pages"]!!.jsonArray
        assertTrue(cases.size >= 20)
        for (c in cases.map { it.jsonObject }) assertEquals(str(c, "name"), str(c, "page"), SettingsAsk.page(str(c, "url")!!))
    }

    @Test
    fun open() {
        for (c in file["open"]!!.jsonArray.map { it.jsonObject }) {
            val a = c["ask"]?.takeIf { it !is JsonNull }?.jsonObject
            val ask = a?.let { SettingsAsk.Ask(str(it, "url")!!, it["at"]!!.jsonPrimitive.double, str(it, "person")) }
            val got = SettingsAsk.opens(ask, str(c, "me"), c["seen"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.doubleOrNull, c["since"]!!.jsonPrimitive.double)
            assertEquals(str(c, "name"), c["want"]!!.jsonPrimitive.booleanOrNull, got)
        }
    }

    /** The task list reads the ask (an older server leaves it out). */
    @Test
    fun taskDecodes() {
        val json = Json { ignoreUnknownKeys = true }
        val t = json.decodeFromString(dev.taskdesk.mobile.api.TaskItem.serializer(), """{"id":"t","title":"a","settingsAsk":{"url":"#/settings/memory","at":5,"person":"alice"}}""")
        assertEquals(SettingsAsk.Ask("#/settings/memory", 5.0, "alice"), t.settingsAsk)
        assertEquals(null, json.decodeFromString(dev.taskdesk.mobile.api.TaskItem.serializer(), """{"id":"t"}""").settingsAsk)
    }
}
