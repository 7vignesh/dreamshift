package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.api.TaskItem
import org.junit.Assert.*
import org.junit.Test

class ChatHistoryTest {
    private val main = TaskItem("main", status = "working", busy = true)
    private val early = TaskItem("first", sideOf = "main", pending = "done", createdAt = 1.0)
    private val latest = TaskItem("later", sideOf = "main", asking = true, createdAt = 2.0)

    @Test fun tabsAndLists() {
        val tasks = listOf(latest, main, early)
        assertEquals(listOf(main, early, latest), ChatHistory.tabs(latest, tasks))
        assertEquals(listOf(main.copy(asking = true)), ChatHistory.rollUp(tasks))
        assertEquals(listOf(main), ChatHistory.rollUp(listOf(main, early)))
        assertEquals(listOf(early), ChatHistory.rollUp(listOf(early)))
        val archived = latest.copy(status = "archived")
        assertEquals(listOf(main), ChatHistory.tabs(main, listOf(main, archived)))
        val old = main.copy(status = "archived")
        assertEquals(listOf(old, archived), ChatHistory.tabs(old, listOf(old, archived)))
    }

    @Test fun commands() {
        val cmd = ChatHistory.Command("compact", "compact the chat", listOf("small"), run = ChatHistory.Run("command", "compact"))
        val other = ChatHistory.Command("review", "review a pull request", run = ChatHistory.Run("agent"))
        val all = listOf(cmd, other)
        assertEquals(listOf(cmd), ChatHistory.matches("/sm", all))
        assertEquals(listOf(other), ChatHistory.matches("/request", all))
        assertEquals(cmd, ChatHistory.local("/compact", all))
        // As a Chinese or Japanese keyboard types the slash and name (TextIn.slashDraft).
        assertEquals(listOf(cmd), ChatHistory.matches("／ｓｍ", all))
        assertEquals(listOf(cmd), ChatHistory.matches("・sm", all))
        assertEquals(cmd, ChatHistory.local("／ｃｏｍｐａｃｔ", all))
        assertNull(ChatHistory.local("/compact keep this", all))
        assertNull(ChatHistory.local("/review", all))
    }

    @Test fun checkpoints() {
        val message = ChatEvent(id = "e", kind = "user", by = "person", uuid = "123")
        assertTrue(ChatHistory.checkpoint(main, message))
        assertFalse(ChatHistory.checkpoint(main, message.copy(queued = true)))
        assertFalse(ChatHistory.checkpoint(main, message.copy(uuid = null)))
        assertFalse(ChatHistory.checkpoint(main, message.copy(id = "local-1")))
        assertTrue(ChatHistory.checkpoint(main.copy(provider = "codex"), message.copy(uuid = null)))
    }
}
