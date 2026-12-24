package dev.taskdesk.mobile

import java.time.LocalDate
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale

/**
 * The to-do list's rules (web/todos.ts, ios/Dreamshift/Todos.swift `TodoRules`): a due day without a time is due at 9:00;
 * the list is grouped Overdue, Today, Next 7 days, Later, No date. Pure, tested.
 */
object TodoRules {
    enum class Tone { OVERDUE, TODAY, SOON, LATER }
    /** The buckets (English: also the keys `bucket` returns; show them with `bucketName`). */
    val BUCKETS = listOf("Overdue", "Today", "Next 7 days", "Later", "No date")
    /** The other grouping, by priority (web/todos.ts PRIO_BUCKETS): urgent first, none last. */
    val PRIO_BUCKETS = listOf("Urgent", "High", "Medium", "Low", "No priority")
    fun prioBucket(p: Int): String = if (p in 1..4) PRIO_BUCKETS[p - 1] else "No priority"

    /** A bucket's name in the app's language. */
    fun bucketName(b: String): String = tr(b)
    private val DUE = Regex("""^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$""")

    fun hasTime(due: String) = due.contains('T')

    fun date(due: String): LocalDateTime? {
        val m = DUE.matchEntire(due.trim()) ?: return null
        val (y, mo, d) = m.destructured
        val h = m.groupValues[4].ifEmpty { "9" }.toInt()
        val mi = m.groupValues[5].ifEmpty { "0" }.toInt()
        return runCatching { LocalDateTime.of(y.toInt(), mo.toInt(), d.toInt(), h, mi) }.getOrNull()
    }

    fun label(due: String, now: LocalDateTime = LocalDateTime.now()): Pair<String, Tone> {
        val d = date(due) ?: return due to Tone.LATER
        val de = I18n.lang == Lang.DE
        val loc = if (I18n.lang == Lang.EN) Locale.ENGLISH else I18n.locale
        val days = daysAway(d, now)
        val time = if (hasTime(due)) " " + d.format(DateTimeFormatter.ofPattern("HH:mm")) else ""
        val overdue = if (hasTime(due)) d.isBefore(now) else days < 0
        if (overdue) {
            if (days < 0) return (if (days == -1) tr("Yesterday") + time else tr("{n} days overdue", "n" to -days)) to Tone.OVERDUE
            return tr("Today") + time to Tone.OVERDUE
        }
        if (days == 0) return tr("Today") + time to Tone.TODAY
        if (days == 1) return tr("Tomorrow") + time to Tone.SOON
        if (days < 7) return d.format(DateTimeFormatter.ofPattern("EEE", loc)) + time to (if (days <= 3) Tone.SOON else Tone.LATER)
        val pattern = if (d.year == now.year) (if (de) "d. MMM" else "d MMM") else (if (de) "d. MMM yyyy" else "d MMM yyyy")
        return d.format(DateTimeFormatter.ofPattern(pattern, loc)) + time to Tone.LATER
    }

    /** Calendar days from today to [d]: 0 today, 1 tomorrow, -1 yesterday. */
    fun daysAway(d: LocalDateTime, now: LocalDateTime): Int = ChronoUnit.DAYS.between(now.toLocalDate(), d.toLocalDate()).toInt()

    /** Which heading a to-do sorts under: by calendar day, like its label, so a day is never split in two. */
    fun bucket(due: String?, now: LocalDateTime = LocalDateTime.now()): String {
        val d = due?.let(::date) ?: return "No date"
        return when (label(due, now).second) {
            Tone.OVERDUE -> "Overdue"
            Tone.TODAY -> "Today"
            else -> if (daysAway(d, now) < 7) "Next 7 days" else "Later"
        }
    }

    fun dayString(d: LocalDate): String = d.toString()

    /** The reminder steps the editors offer, minutes before the due time (web/todos.ts `REMIND_STEPS`, the iPhone's `steps`). */
    val STEPS: List<Pair<Int, String>> get() = listOf(15 to tr("15 min"), 60 to tr("1 hour"), 180 to tr("3 hours"), 1440 to tr("1 day"), 2880 to tr("2 days"), 10080 to tr("1 week"))

    /** A step's words, also for one the web set that is not in the list (web/todos.ts `remindLabel`). */
    fun remindLabel(min: Int): String = STEPS.firstOrNull { it.first == min }?.second ?: when {
        min % 10080 == 0 -> tr("{n} weeks", "n" to min / 10080)
        min % 1440 == 0 -> tr("{n} days", "n" to min / 1440)
        min % 60 == 0 -> tr("{n} hours", "n" to min / 60)
        else -> tr("{n} min", "n" to min)
    }

    /** What the editors send: the picked steps, largest first (as the iPhone); none without a due date. */
    fun remindBody(due: String?, picked: Set<Int>): List<Int> = if (due == null) emptyList() else picked.sortedDescending()

    /** A due time on a day: `YYYY-MM-DDTHH:MM`; `time` null keeps the day only (due at 9:00). */
    fun withTime(due: String, time: Pair<Int, Int>?): String {
        val day = due.substringBefore('T')
        return if (time == null) day else "%sT%02d:%02d".format(Locale.ROOT, day, time.first, time.second)
    }

    /** One row: an own to-do (`ownId`) or an open to-do of a done card (`taskId` + `index`). Serializable: an open editor keeps its row when the phone turns. */
    data class Entry(val key: String, val text: String, val notes: String?, val due: String?, val group: String?, val at: Double, val ownId: String?, val taskId: String?, val index: Int?, val taskTitle: String?, val remind: List<Int> = emptyList(), val priority: Int = 0, val agentTask: String? = null) : java.io.Serializable

    /** Open to-dos, own and from done cards, earliest due first; the ones without a date after them, newest first. */
    fun entries(own: List<dev.taskdesk.mobile.api.OwnTodo>, tasks: List<dev.taskdesk.mobile.api.TaskItem>, me: String?): List<Entry> {
        val out = own.filter { it.done != true }.map { t ->
            Entry("own:${t.id}", t.text, t.notes, t.due, t.group, t.at, t.id, t.taskId, null, t.taskId?.let { id -> tasks.firstOrNull { it.id == id }?.title }, t.remind.orEmpty(), t.priority, agentTask = t.agentTask)
        }.toMutableList()
        for (t in tasks) {
            if (me != null && t.owner != null && t.owner != me) continue
            for (td in t.openTodos.orEmpty()) out += Entry("${t.id}#${td.i}", td.text, null, td.due, td.group, t.updatedAt, null, t.id, td.i, t.title, td.remind.orEmpty(), agentTask = td.agentTask)
        }
        return out.sortedWith { a, b ->
            val x = a.due?.let(::date)
            val y = b.due?.let(::date)
            when {
                x != null && y != null -> if (x == y) b.at.compareTo(a.at) else x.compareTo(y)
                x != null -> -1
                y != null -> 1
                else -> b.at.compareTo(a.at)
            }
        }
    }

    /** A ticked to-do under Done: an own one (`ownId`) or a done card's (`taskId` + `index`). A tap unticks it. */
    data class Done(val key: String, val text: String, val group: String?, val at: Double, val ownId: String?, val taskId: String?, val index: Int?)

    /**
     * To-dos › Done (the iPhone's folded section): own ticked to-dos of the group filter, newest tick first (at most 30),
     * then the done cards' ticked ones, only without a filter (they have no group), newest first.
     */
    fun done(own: List<dev.taskdesk.mobile.api.OwnTodo>, tasks: List<dev.taskdesk.mobile.api.TaskItem>, me: String?, filter: String?): List<Done> {
        val mine = own.filter { it.done == true && (filter == null || it.group == filter) }
            .sortedByDescending { it.doneAt ?: 0.0 }.take(30)
            .map { Done("own:${it.id}", it.text, it.group, it.doneAt ?: 0.0, it.id, null, null) }
        if (filter != null) return mine
        val cards = tasks.filter { me == null || it.owner == null || it.owner == me }
            .flatMap { t -> t.doneTodos.orEmpty().map { Done("${t.id}#${it.i}", it.text, null, it.at, null, t.id, it.i) } }
            .sortedByDescending { it.at }
        return mine + cards
    }
}
