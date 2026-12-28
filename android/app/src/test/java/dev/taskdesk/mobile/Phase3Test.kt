package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.BotStats
import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.api.OwnTodo
import dev.taskdesk.mobile.api.TaskItem
import dev.taskdesk.mobile.api.json
import dev.taskdesk.mobile.ui.NewTask
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class Phase3Test {
    @Test fun `attachments use the same text as the web composer and split back`() {
        val text = Attachments.compose("Look at this", listOf("/home/a/.taskdesk/uploads/2026-12-06/x.png", "/tmp/b.pdf"))
        assertEquals("Look at this\n\nAttached files (open them with the Read tool):\n- /home/a/.taskdesk/uploads/2026-12-06/x.png\n- /tmp/b.pdf", text)
        assertEquals("Look at this" to listOf("/home/a/.taskdesk/uploads/2026-12-06/x.png", "/tmp/b.pdf"), Attachments.split(text))
        assertEquals("plain", Attachments.compose(" plain ", emptyList()))
        assertEquals("Attached files (open them with the Read tool):\n- /x.jpg", Attachments.compose("", listOf("/x.jpg")))
        // The web composer numbers images ("[image #1]" in the text): the number is not part of the path.
        assertEquals("See [image #1]" to listOf("/u/x.png", "/u/b.pdf"), Attachments.split("See [image #1]\n\nAttached files (open them with the Read tool):\n- /u/x.png (image #1)\n- /u/b.pdf"))
    }

    @Test fun `image labels name their files and split the text for chips`() {
        val text = "See [image #1] and [image #2].\n\nAttached files (open them with the Read tool):\n- /u/x.png (image #1)\n- /u/b.pdf\n- /u/my file (1).png (image #2)"
        assertEquals(mapOf(1 to "/u/x.png", 2 to "/u/my file (1).png"), Attachments.imageRefs(text))
        assertEquals(emptyMap<Int, String>(), Attachments.imageRefs("no files"))
        assertEquals(listOf("See " to null, "[image #1]" to 1, " and " to null, "[image #12]" to 12, "." to null), Attachments.refParts("See [image #1] and [image #12]."))
        assertEquals(listOf("plain" to null), Attachments.refParts("plain"))
    }

    @Test fun `media of a card - its paths and file links to images and videos`() {
        val e = json.decodeFromString(ChatEvent.serializer(), """{"id":"1","kind":"done","media":["/a.png"],"links":[{"label":"v","url":"file:///b%20c.mp4"},{"label":"doc","url":"file:///d.pdf"},{"label":"same","url":"file:///a.png"}]}""")
        assertEquals(listOf("/a.png", "/b c.mp4"), Media.of(e))
        assertTrue(Media.isVideo("/x/Y.MOV"))
        assertTrue(!Media.isMedia("/x/y.pdf"))
    }

    @Test fun `wav header is 16 kHz mono 16 bit`() {
        val wav = Wav.of(ByteArray(32_000))
        val b = ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals("RIFF", String(wav, 0, 4))
        assertEquals(36 + 32_000, b.getInt(4))
        assertEquals("WAVE", String(wav, 8, 4))
        assertEquals(1, b.getShort(22).toInt())
        assertEquals(16_000, b.getInt(24))
        assertEquals(16, b.getShort(34).toInt())
        assertEquals(32_000, b.getInt(40))
        assertEquals(1.0, Wav.seconds(wav), 0.0001)
    }

    // The due label and heading: web/todos.cases.json (TodoRulesTest).
    @Test fun `to-do due dates - a day that does not exist is none`() {
        assertEquals(null, TodoRules.date("2026-02-30"))
    }

    @Test fun `to-do list - own and done-card to-dos, earliest due first, others newest first`() {
        val own = listOf(
            OwnTodo(id = "a", text = "no date old", at = 1.0),
            OwnTodo(id = "b", text = "due later", due = "2026-12-20", at = 2.0),
            OwnTodo(id = "c", text = "done", done = true, at = 3.0),
            OwnTodo(id = "d", text = "no date new", at = 5.0),
        )
        val tasks = listOf(
            TaskItem(id = "t1", title = "T1", updatedAt = 4.0, openTodos = listOf(TaskItem.OpenTodo(0, "card todo", due = "2026-12-07"))),
            TaskItem(id = "t2", title = "Theirs", owner = "bob", openTodos = listOf(TaskItem.OpenTodo(0, "not mine"))),
        )
        val e = TodoRules.entries(own, tasks, me = "alice")
        assertEquals(listOf("card todo", "due later", "no date new", "no date old"), e.map { it.text })
        assertEquals("t1" to 0, e[0].taskId to e[0].index)
    }

    @Test fun `to-do reminders - the web's steps, words and what the editors send`() {
        assertEquals(listOf(15, 60, 180, 1440, 2880, 10080), TodoRules.STEPS.map { it.first })
        assertEquals("1 hour", TodoRules.remindLabel(60))
        assertEquals("2 weeks", TodoRules.remindLabel(20160))
        assertEquals("3 days", TodoRules.remindLabel(4320))
        assertEquals("2 hours", TodoRules.remindLabel(120))
        assertEquals("45 min", TodoRules.remindLabel(45))
        assertEquals(listOf(1440, 60, 15), TodoRules.remindBody("2026-12-07", setOf(15, 1440, 60)))
        assertEquals(emptyList<Int>(), TodoRules.remindBody(null, setOf(15)))
        assertEquals("2026-12-07T08:05", TodoRules.withTime("2026-12-07", 8 to 5))
        assertEquals("2026-12-07", TodoRules.withTime("2026-12-07T08:05", null))
        val own = json.decodeFromString(OwnTodo.serializer(), """{"id":"a","text":"x","due":"2026-12-07","remind":[60,15],"at":1}""")
        val e = TodoRules.entries(listOf(own), emptyList(), null)
        assertEquals(listOf(60, 15), e[0].remind)
        val card = json.decodeFromString(TaskItem.serializer(), """{"id":"t","openTodos":[{"i":0,"text":"y","due":"2026-12-08","remind":[1440]}]}""")
        assertEquals(listOf(1440), TodoRules.entries(emptyList(), listOf(card), null)[0].remind)
    }

    @Test fun `a new issue carries its due date and reminders`() {
        val b = IssueRules.newIssueBody("Pay rent", "", "todo", 0, null, "g1", emptyList(), "2026-12-07T09:30", listOf(60))
        assertEquals("2026-12-07T09:30", b["due"])
        assertEquals(listOf(60), b["remind"])
        val none = IssueRules.newIssueBody("Pay rent", "", "todo", 0, null, "g1", emptyList())
        assertTrue("due" !in none && "remind" !in none)
    }

    @Test fun `waiting for room and closing the computer read like the iPhone`() {
        val t = json.decodeFromString(TaskItem.serializer(), """{"id":"t","placeWait":{"since":1,"reason":"the server is busy","text":"x","mode":"wait"}}""")
        assertEquals("the server is busy", t.placeWait?.reason)
        assertEquals(null, json.decodeFromString(TaskItem.serializer(), """{"id":"t"}""").placeWait)
        assertEquals("No chat runs on your computer: close it whenever you like.", dev.taskdesk.mobile.vault.closingText(0, 0))
        assertEquals("Moving 1 chat to the server.", dev.taskdesk.mobile.vault.closingText(1, 0))
        assertEquals("Moving 3 chats to the server: working ones finish their step, push and go on there (up to a minute).", dev.taskdesk.mobile.vault.closingText(3, 2))
    }

    @Test fun `bots group by company like the iPhone`() {
        fun bot(id: String, company: String? = null, channel: String? = null) = BotStats(id = id, bot = BotStats.Info(name = id, company = company), channel = channel)
        assertEquals(listOf(""), Bots.groups(listOf(bot("a"), bot("b"))).map { it.first })
        val g = Bots.groups(listOf(bot("x", "Zeta"), bot("wa", channel = "whatsapp"), bot("y", "acme"), bot("z"), bot("p", "Personal")))
        assertEquals(listOf("Personal", "acme", "Zeta", "Other"), g.map { it.first })
        assertEquals(listOf("wa", "p"), g[0].second.map { it.id })
        assertEquals("Needs you", Bots.state(bot("n").copy(needsYou = true)))
    }

    @Test fun `new task model - default, automatic, or a provider's model`() {
        val n = NewTask("p", "/w", null, "claude\u0000opus", emptyList(), null)
        assertEquals("claude" to "opus", n.provider to n.modelId)
        val a = NewTask("p", "/w", null, "auto", emptyList(), null)
        assertEquals("auto" to "auto", a.provider to a.modelId)
        assertEquals(null to null, NewTask("p", "/w", null, "", emptyList(), null).let { it.provider to it.modelId })
    }

    @Test fun `segments - Working only with the working chip`() {
        assertEquals(listOf(Segment.ACTIVE, Segment.LATER, Segment.ARCHIVE, Segment.FLOWS), Segment.shown(false))
        assertEquals(Segment.ACTIVE, Segment.of(View.WORKING))
        assertEquals(Segment.WORKING, Segment.of(View.WORKING, workingChip = true))
        assertEquals("Needs you", Segment.label(Segment.ACTIVE, true))
    }
}
