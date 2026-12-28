package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ChatPage
import org.junit.Assert.assertEquals
import org.junit.Test

/** The open chat loads its end only (ChatPage, like the iPhone's ChatModel.page): a Bot's whole chat was 20 MB at
 *  every change (server/store.ts eventsPage brings the open cards and decision stacks along). Older pages come with
 *  `before`. */
class ChatPageTest {
    @Test fun pathAsksForAPageOfTheFoldedChat() {
        assertEquals("/api/tasks/t1/events?folded=1&limit=300&item=1", ChatPage.path("t1", true, ChatPage.SIZE))
        assertEquals("/api/tasks/t1/events?limit=60&item=1", ChatPage.path("t1", false, ChatPage.TAIL))
        assertEquals("/api/tasks/t1/events?folded=1&item=1", ChatPage.path("t1", true, null))
        assertEquals("/api/tasks/t1/events?item=1", ChatPage.path("t1", false, null))
    }

    @Test fun pathAsksForThePageBeforeAnEvent() {
        // An older page as the person scrolls up (ChatPaging, Store.loadEarlierChat): `before` comes after the limit.
        assertEquals("/api/tasks/t1/events?folded=1&limit=300&before=e42&item=1", ChatPage.path("t1", true, ChatPage.SIZE, before = "e42"))
        assertEquals("/api/tasks/t1/events?limit=300&before=a%2Fb+c%26d&item=1", ChatPage.path("t1", false, ChatPage.SIZE, before = "a/b c&d"))
    }

    @Test fun decodesAPageAndAServerFromBeforePages() {
        val page = ChatPage.decode("""{"events":[{"id":"s","at":0,"kind":"stack"},{"id":"a","at":1,"kind":"assistant","text":"hi"}],"older":41,"version":"x.1","from":"a"}""")
        assertEquals(listOf("s", "a"), page.events.map { it.id })
        assertEquals(41, page.older)
        // Where the page's own run starts: the stack before it was carried along.
        assertEquals("a", page.from)
        // An older server answers the whole chat as a plain list: nothing is before it.
        val whole = ChatPage.decode("""[{"id":"a","at":1,"kind":"assistant","text":"hi"}]""")
        assertEquals(listOf("a"), whole.events.map { it.id })
        assertEquals(0, whole.older)
        assertEquals(null, whole.from)
    }
}
