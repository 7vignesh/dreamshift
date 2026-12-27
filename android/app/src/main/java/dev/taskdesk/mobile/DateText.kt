package dev.taskdesk.mobile

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.time.temporal.TemporalAccessor

/**
 * Every day and date the app writes, in the app's language (I18n.localeOf): the day and month ("24 Dec", German
 * "24. Dez.", French "24 déc.", Spanish "24 dic"), the short weekday, and the rule for a time that may lie weeks back or
 * ahead. One place instead of a "d. MMM" pattern per screen. Pure, tested (DateTextTest); ios/Dreamshift/DateText.swift
 * keeps the same rules.
 */
object DateText {
    /** The day and month ("24 Dec"; German writes the day with a dot, "24. Dez."), with the year when `year`. */
    fun day(t: TemporalAccessor, year: Boolean = false, lang: Lang = I18n.lang): String {
        val dm = if (lang == Lang.DE) "d. MMM" else "d MMM" // i18n-ignore: a date pattern
        return DateTimeFormatter.ofPattern(if (year) "$dm yyyy" else dm, I18n.localeOf(lang)).format(t)
    }

    /** The short weekday ("Tue", "Di.", "mar.", "mar"). */
    fun weekday(t: TemporalAccessor, lang: Lang = I18n.lang): String = DateTimeFormatter.ofPattern("EEE", I18n.localeOf(lang)).format(t)

    /** "09:30" today, "Tue 09:30" within six days before or after, else the day and time ("24 Dec 09:30", "3 Jan 2027
     *  09:30" in another year). For a time weeks away (a Bot's next or last run), where "Tue 09:30" would read as this
     *  week's. */
    fun stamp(ms: Long, now: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault(), lang: Lang = I18n.lang): String {
        val t = Instant.ofEpochMilli(ms).atZone(zone)
        val n = Instant.ofEpochMilli(now).atZone(zone)
        val days = Math.abs(ChronoUnit.DAYS.between(n.toLocalDate(), t.toLocalDate()))
        val time = DateTimeFormatter.ofPattern("HH:mm").format(t)
        return when {
            days == 0L -> time
            days < 7 -> "${weekday(t, lang)} $time"
            else -> "${day(t, t.year != n.year, lang)} $time"
        }
    }
}
