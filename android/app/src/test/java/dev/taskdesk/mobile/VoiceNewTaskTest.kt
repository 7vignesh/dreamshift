package dev.taskdesk.mobile

import android.os.Looper
import dev.taskdesk.mobile.api.Api
import dev.taskdesk.mobile.api.json
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** A chat started by voice asks the server for the same chat as a typed one: Incognito and the model's options go along. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class VoiceNewTaskTest {
    /** New chat shows recordings that were not sent, also in the tests that run after this one. */
    @After fun tearDown() = VoiceOutbox.clear()

    private fun created(incognito: Boolean) = runBlocking {
        var body = ""
        val server = LocalHttpStub { req ->
            if (req.path == "/api/tasks" && req.method == "POST") body = req.body.decodeToString()
            LocalHttpStub.Action.Reply(200, mapOf("Content-Type" to "application/json"), """{"id":"x"}""")
        }
        try {
            val pairing = Pairing("127.0.0.1", server.port, "b".repeat(32))
            val store = Store(RuntimeEnvironment.getApplication())
            store.pairing.value = pairing
            store.newTask("", "/work", null, voice = ByteArray(44), incognito = incognito, traits = mapOf("effort" to JsonPrimitive("high"))) {}
            shadowOf(Looper.getMainLooper()).idle()
            VoiceOutbox.deliver(Api(pairing), VoiceOutbox.items.value.last().id)
        } finally { server.stop() }
        json.parseToJsonElement(body).jsonObject
    }

    @Test fun incognitoGoesAlong() = assertEquals(JsonPrimitive(true), created(incognito = true)["incognito"])

    @Test fun modelOptionsGoAlong() = assertEquals("""{"effort":"high"}""", created(incognito = false)["traits"].toString())
}
