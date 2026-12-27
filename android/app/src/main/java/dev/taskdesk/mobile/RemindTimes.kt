package dev.taskdesk.mobile

import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.time.temporal.TemporalAdjusters

/** Remind me: the times the Later menu offers, and how the toast says when a task comes back. Pure, tested. */
object RemindTimes {
    data class Preset(val label: String, val at: Long)

    fun presets(now: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault()): List<Preset> {
        val t = ZonedDateTime.ofInstant(Instant.ofEpochMilli(now), zone)
        val nine = LocalTime.of(9, 0)
        val sixPm = LocalTime.of(18, 0)
        val evening = t.with(sixPm)
        val late = evening.toInstant().toEpochMilli() - now < 3_600_000L
        val eveningPreset = if (late) Preset(tr("Tomorrow evening"), t.plusDays(1).with(sixPm).toInstant().toEpochMilli())
        else Preset(tr("This evening"), evening.toInstant().toEpochMilli())
        val tomorrow = t.plusDays(1).with(nine)
        val monday = t.with(TemporalAdjusters.next(DayOfWeek.MONDAY)).with(nine)
        return listOf(
            Preset(tr("In 1 hour"), t.plusHours(1).toInstant().toEpochMilli()),
            Preset(tr("In 3 hours"), t.plusHours(3).toInstant().toEpochMilli()),
            eveningPreset,
            Preset(tr("Tomorrow 9:00"), tomorrow.toInstant().toEpochMilli()),
            Preset(tr("Monday 9:00"), monday.toInstant().toEpochMilli()),
            Preset(tr("In one week"), now + 7L * 86_400_000L),
        )
    }

    /** A relative delay starts at the tap. Keep it relative and never show a past preview. */
    fun preview(at: String?, atMs: Double?, now: Long = System.currentTimeMillis()): String? {
        val phrase = at?.trim()?.takeIf { it.isNotEmpty() }
        if (phrase?.startsWith("+") == true) return phrase
        return atMs?.toLong()?.takeIf { it > now }?.let { text(it, now) } ?: phrase
    }

    /** "15:30", "tomorrow 9:00", "Mon 9:00" (within a week), else "12 Dec 9:00"; in the app's language. */
    fun text(at: Long, now: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault(), lang: Lang = I18n.lang): String {
        val t = ZonedDateTime.ofInstant(Instant.ofEpochMilli(at), zone)
        val n = ZonedDateTime.ofInstant(Instant.ofEpochMilli(now), zone)
        val days = ChronoUnit.DAYS.between(n.toLocalDate(), t.toLocalDate())
        val time = t.format(DateTimeFormatter.ofPattern("H:mm"))
        return when {
            days == 0L -> time
            days == 1L -> translate(lang, "tomorrow {time}", I18n.dicts[lang].orEmpty(), "time" to time)
            days in 2..6 -> DateText.weekday(t, lang) + " $time"
            // Another year's day names its year: a yearly job's next run is "17 Dec 2027", never "17 Dec" (yesterday).
            else -> DateText.day(t, t.year != n.year, lang) + " $time"
        }
    }

    /** Whether `at` falls on the same local calendar day as `now`. */
    fun isToday(at: Long, now: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault()): Boolean =
        ZonedDateTime.ofInstant(Instant.ofEpochMilli(at), zone).toLocalDate() ==
            ZonedDateTime.ofInstant(Instant.ofEpochMilli(now), zone).toLocalDate()

    /** "At…": the date picker's day (UTC midnight, as Material's DatePicker gives it) at `hour`:`minute` in this phone's
     *  time zone. Pure, tested. */
    fun at(dateUtcMillis: Long, hour: Int, minute: Int, zone: ZoneId = ZoneId.systemDefault()): Long {
        val day = Instant.ofEpochMilli(dateUtcMillis).atZone(java.time.ZoneOffset.UTC).toLocalDate()
        return day.atTime(hour, minute).atZone(zone).toInstant().toEpochMilli()
    }
}
