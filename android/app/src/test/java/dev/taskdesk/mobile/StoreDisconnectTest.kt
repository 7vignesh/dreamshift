package dev.taskdesk.mobile

import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

/** disconnectAll must await Push.unregister before forgetting the mesh node (and still forget on failure). */
class StoreDisconnectTest {
    @Test
    fun `cleanupLastPairing unregisters push before forgetting mesh and still forgets on failure`() = runBlocking {
        val mesh = MeshLink(control = "https://mesh.example", target = "100.64.0.1:5271")
        val pairing = Pairing(host = "server", port = 5271, token = "tok", mesh = mesh)
        val events = mutableListOf<String>()

        Store.cleanupLastPairing(
            pairing,
            tellServer = true,
            unregister = { events += "unregister-start"; delay(20); events += "unregister-end" },
            forgetMesh = { events += "forget-mesh" },
        )
        assertEquals(listOf("unregister-start", "unregister-end", "forget-mesh"), events)

        events.clear()
        runCatching {
            Store.cleanupLastPairing(
                pairing,
                tellServer = true,
                unregister = { events += "unregister-fail"; error("boom") },
                forgetMesh = { events += "forget-mesh" },
            )
        }
        assertEquals(listOf("unregister-fail", "forget-mesh"), events)
    }
}
