package dev.taskdesk.mobile

import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneOffset

class DateTextTest {
    private val day = LocalDate.of(2026, 12, 24)

    @Test fun `the day and month in each language`() {
        assertEquals("24 Dec", DateText.day(day, lang = Lang.EN))
        // German writes the day with a dot, as the chat's own reminder line does.
        assertEquals("24. Dez.", DateText.day(day, lang = Lang.DE))
        assertEquals("24 déc.", DateText.day(day, lang = Lang.FR))
        assertEquals("24 dic", DateText.day(day, lang = Lang.ES))
        assertEquals("24. Dez. 2026", DateText.day(day, year = true, lang = Lang.DE))
        assertEquals("24 Dec 2026", DateText.day(day, year = true, lang = Lang.EN))
    }

    @Test fun `the short weekday in each language`() {
        assertEquals("Thu", DateText.weekday(day, Lang.EN))
        assertEquals("Do.", DateText.weekday(day, Lang.DE))
        assertEquals("jeu.", DateText.weekday(day, Lang.FR))
        assertEquals("jue", DateText.weekday(day, Lang.ES))
    }

    @Test fun `a stamp weeks away names the date, not a weekday`() {
        val now = 1_800_000_000_000L
        val utc = ZoneOffset.UTC
        assertEquals("08:00", DateText.stamp(now / 86_400_000 * 86_400_000 + 8 * 3_600_000L, now, utc, Lang.EN))
        assertEquals(true, DateText.stamp(now + 2 * 86_400_000L, now, utc, Lang.EN).matches(Regex("[A-Z][a-z]{2} \\d\\d:\\d\\d")))
        // Weeks away (a monthly job's next run, a last run long ago): the date, not a weekday that reads as this week's.
        val noon = 1_797_595_200_000L // Fri 18 Dec 2026 12:00 UTC
        assertEquals("8 Jan 2027 09:00", DateText.stamp(noon + 21 * 86_400_000L - 3 * 3_600_000L, noon, utc, Lang.EN))
        assertEquals("27 Nov 09:00", DateText.stamp(noon - 21 * 86_400_000L - 3 * 3_600_000L, noon, utc, Lang.EN))
        assertEquals("Tue 09:00", DateText.stamp(noon + 4 * 86_400_000L - 3 * 3_600_000L, noon, utc, Lang.EN))
        assertEquals("27. Nov. 09:00", DateText.stamp(noon - 21 * 86_400_000L - 3 * 3_600_000L, noon, utc, Lang.DE))
        assertEquals("Di. 09:00", DateText.stamp(noon + 4 * 86_400_000L - 3 * 3_600_000L, noon, utc, Lang.DE))
    }
}
