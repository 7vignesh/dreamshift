package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.TaskItem
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File

/** The saved list with its ETag (ChatCache): the first load after a start resumes with it (Store.resumeList), so it
 *  must only ever name exactly the list saved with it. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ChatCacheTest {
    private val ctx get() = RuntimeEnvironment.getApplication()
    private lateinit var cache: ChatCache
    private val list = listOf(TaskItem(id = "a", title = "One", updatedAt = 1.0), TaskItem(id = "b", title = "Two", updatedAt = 2.0))

    @Before
    fun clean() {
        cache = ChatCache(ctx)
        cache.clear()
    }

    @Test
    fun savesTheEtagWithTheList() {
        cache.saveTasksText(cache.encodeTasks(list), "W/\"abc\"")
        assertEquals(list, cache.tasks())
        assertEquals("W/\"abc\"", cache.listEtag())
        assertTrue(cache.listAt() != null)
    }

    @Test
    fun aListWithoutAnEtagDropsTheOldOne() {
        cache.saveTasksText(cache.encodeTasks(list), "W/\"abc\"")
        cache.saveTasksText(cache.encodeTasks(list.take(1)))
        assertEquals(list.take(1), cache.tasks())
        assertNull(cache.listEtag())
    }

    @Test
    fun anOldCacheWithoutAnEtagStillLoads() {
        // A list saved by a build before the ETag: tasks.json only.
        val dir = File(ctx.filesDir, "cache").apply { mkdirs() }
        File(dir, "tasks.json").writeText(cache.encodeTasks(list))
        assertEquals(list, ChatCache(ctx).tasks())
        assertNull(ChatCache(ctx).listEtag())
    }

    @Test
    fun aTouchMovesTheListsTimeOnly() {
        cache.saveTasksText(cache.encodeTasks(list), "W/\"abc\"")
        cache.touchList(1_000_000_000_000)
        assertEquals(1_000_000_000_000, cache.listAt())
        assertEquals(list, cache.tasks())
        assertEquals("W/\"abc\"", cache.listEtag())
    }

    @Test
    fun clearTakesTheEtagToo() {
        cache.saveTasksText(cache.encodeTasks(list), "W/\"abc\"")
        cache.clear()
        assertNull(cache.listEtag())
        assertNull(cache.listAt())
        assertTrue(cache.tasks().isEmpty())
    }
}
