package dev.taskdesk.mobile

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** What an address bar opens: every case of web/omnibox.cases.json, the same cases web/omnibox.test.ts runs. */
class OmniboxTest {
    @Test fun sharedCases() {
        val cases = Json.parseToJsonElement(javaClass.classLoader!!.getResource("omnibox.cases.json")!!.readText()).jsonObject["cases"]!!.jsonArray
        assertTrue(cases.size > 20)
        for (c in cases.map { it.jsonArray }) {
            val typed = c[0].jsonPrimitive.content
            val opens = c[1].takeUnless { it is JsonNull }?.jsonPrimitive?.content
            assertEquals(typed, opens, Omnibox.addressOrSearch(typed))
        }
    }
}
