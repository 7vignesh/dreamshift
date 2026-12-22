package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ChatPage
import org.junit.Assert.assertEquals
import org.junit.Test

/** The open chat loads its end only (ChatPage, like the iPhone's ChatModel.page): a Bot's whole chat was 20 MB at
 *  every change (server/store.ts eventsPage brings the open cards and decision stacks along). */
class ChatPageTest {
    @Test fun pathAsksForAPageOfTheFoldedChat() {
        assertEquals("/api/tasks/t1/events?folded=1&limit=300", ChatPage.path("t1", true, ChatPage.SIZE))
        assertEquals("/api/tasks/t1/events?limit=60", ChatPage.path("t1", false, ChatPage.TAIL))
        assertEquals("/api/tasks/t1/events?folded=1", ChatPage.path("t1", true, null))
        assertEquals("/api/tasks/t1/events", ChatPage.path("t1", false, null))
    }

    @Test fun decodesAPageAndAServerFromBeforePages() {
        val page = ChatPage.decode("""{"events":[{"id":"a","at":1,"kind":"assistant","text":"hi"}],"older":41,"version":"x.1","from":"a"}""")
        assertEquals(listOf("a"), page.first.map { it.id })
        assertEquals(41, page.second)
        // An older server answers the whole chat as a plain list: nothing is before it.
        val whole = ChatPage.decode("""[{"id":"a","at":1,"kind":"assistant","text":"hi"}]""")
        assertEquals(listOf("a"), whole.first.map { it.id })
        assertEquals(0, whole.second)
    }
}
