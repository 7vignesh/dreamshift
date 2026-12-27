package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.TaskItem
import org.junit.Assert.assertEquals
import org.junit.Test

/** The same cases as web/issuekey.test.ts: an issue key at the start or end of a title stays out of the list's title. */
class IssueKeyTest {
    @Test fun keyAtTheStartOrEndComesOff() {
        assertEquals(IssueKey.Split("rebase, merge and deploy", "LIN-39"), IssueKey.split("LIN-39: rebase, merge and deploy"))
        assertEquals(IssueKey.Split("Fix login", "ENG-7"), IssueKey.split("[ENG-7] Fix login"))
        assertEquals(IssueKey.Split("new onboarding", "LIN-4"), IssueKey.split("LIN-4 – new onboarding"))
        assertEquals(IssueKey.Split("Fix login", "LIN-12"), IssueKey.split("Fix login (LIN-12)"))
        assertEquals(IssueKey.Split("Fix login", "LIN-12"), IssueKey.split("Fix login [LIN-12]"))
        assertEquals(IssueKey.Split("call tests without caller history", "LIN-531"), IssueKey.split("LIN-531 call tests without caller history"))
    }

    @Test fun otherTitlesStayAsTheyAre() {
        assertEquals(IssueKey.Split("Fix login (LIN-12]"), IssueKey.split("Fix login (LIN-12]"))
        assertEquals(IssueKey.Split("Fix login [LIN-12)"), IssueKey.split("Fix login [LIN-12)"))
        assertEquals(IssueKey.Split("Look at LIN-3 and LIN-4"), IssueKey.split("Look at LIN-3 and LIN-4"))
        assertEquals(IssueKey.Split("LIN-39"), IssueKey.split("LIN-39"))
    }

    @Test fun theListRowShowsTheTitleWithoutTheKey() {
        assertEquals("Fix login", RowStatus.title(TaskItem(id = "a", title = "Fix login (LIN-12)", updatedAt = 1.0)))
    }
}
