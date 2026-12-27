package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.TaskItem

/**
 * A task row's status line under the title: which colour (`Kind`) and which word (`Word`). The rule of
 * web/rowstatus.ts, written again here; every case of web/rowstatus.cases.json runs in RowStatusTest (and on the web
 * and the iPhone). Change them together.
 */
object RowStatus {
    enum class Kind { WORK, NEED, BAD, LIMIT, DONE, LATER, FLOW, IDLE }
    enum class Word(val key: String) {
        ROOM("room"), NOW("now"), PASSKEY("passkey"), BACK("back"), LATER("later"), NEXT_RUN("nextRun"), WORKFLOW("workflow"),
        LOGIN_EXPIRED("loginExpired"), NO_MODEL("noModel"), LIMIT("limit"), TURN_FAILED("turnFailed"), ERROR("error"), DONE("done"), YOUR_TURN("yourTurn"), NONE(""),
    }

    /** What the rule reads of a task, plus its list and `needsYou`. */
    data class Input(
        val busy: Boolean, val status: String, val pending: String?, val approval: Boolean = false, val placeWait: Boolean = false,
        val limitLogin: Boolean = false, val limitNoModel: Boolean = false, val limitFailed: Boolean = false, val limitRemoved: Boolean = false, val remindAt: Boolean = false, val view: View, val needsYou: Boolean, val hasRun: Boolean = false,
    )

    fun kind(t: Input): Kind = when {
        // At work also between the agent's own turns (a new task before its first turn, the orchestrator deciding)
        // and while its turn waits for room: never a "Done" check before the task really stopped.
        t.busy || t.placeWait || (t.status == "working" && !t.needsYou) -> Kind.WORK
        t.view == View.REMINDERS -> Kind.LATER
        t.view == View.WORKFLOWS && !t.needsYou -> Kind.FLOW
        t.status == "input" && t.pending == "error" -> Kind.BAD
        t.status == "input" && t.pending == "limit" -> if (t.limitFailed) Kind.BAD else Kind.LIMIT
        t.status == "input" && t.pending == "done" -> Kind.DONE
        t.needsYou -> Kind.NEED
        t.view == View.INPUT && t.pending == "reply" -> Kind.NEED
        else -> Kind.IDLE
    }

    fun word(t: Input): Word {
        if (t.placeWait) return Word.ROOM
        val k = kind(t)
        if (k == Kind.WORK) return Word.NOW
        if (t.approval) return Word.PASSKEY
        return when (k) {
            Kind.LATER -> if (t.remindAt) Word.BACK else Word.LATER
            Kind.FLOW -> if (t.hasRun) Word.NEXT_RUN else Word.WORKFLOW
            Kind.LIMIT -> if (t.limitNoModel || t.limitRemoved) Word.NO_MODEL else if (t.limitLogin) Word.LOGIN_EXPIRED else Word.LIMIT
            Kind.BAD -> if (t.limitFailed) Word.TURN_FAILED else Word.ERROR
            Kind.DONE -> Word.DONE
            Kind.NEED -> Word.YOUR_TURN
            else -> Word.DONE
        }
    }

    /** The round mark at the start of a row (web/rowstatus.ts `rowMark`): the state at a glance. */
    enum class Mark { WORKING, QUESTION, PASSKEY, ERROR, LIMIT, DONE, LATER, WORKFLOW, ARCHIVED, IDLE }

    fun mark(t: Input): Mark {
        val k = kind(t)
        if (k == Kind.WORK) return Mark.WORKING
        if (t.approval) return Mark.PASSKEY
        return when (k) {
            Kind.NEED -> Mark.QUESTION
            Kind.BAD -> Mark.ERROR
            Kind.LIMIT -> Mark.LIMIT
            Kind.DONE -> Mark.DONE
            Kind.LATER -> Mark.LATER
            Kind.FLOW -> Mark.WORKFLOW
            else -> if (t.view == View.ARCHIVED || t.status == "archived") Mark.ARCHIVED else Mark.DONE
        }
    }

    /** The next run of a task's workflow, if it knows one. */
    fun nextRun(t: TaskItem): Double? = t.workflow?.jobs?.filter { it.paused == null }?.mapNotNull { it.nextRunAt }?.minOrNull()

    fun input(t: TaskItem, v: View) = Input(
        busy = t.busy, status = t.status, pending = t.pending, approval = t.approval != null, placeWait = t.placeWait != null,
        limitLogin = t.limitLogin == true, limitNoModel = t.limitNoModel == true, limitFailed = t.limitFailed != null, limitRemoved = t.limitRemoved != null, remindAt = t.remindAt != null, view = v, needsYou = ViewRule.needsYou(t),
        hasRun = nextRun(t) != null,
    )

    /** A Bot's row always carries the Bot's name; an issue key at the start or end of the title stays out (IssueKey). */
    fun title(t: TaskItem): String = t.bot?.name?.trim()?.takeIf { it.isNotEmpty() } ?: IssueKey.split(t.title).title.ifBlank { tr("New chat") }

    /** The status line's text, in the app's language (the agent's own Now line stays as it wrote it). */
    fun text(t: TaskItem, v: View): String = when (word(input(t, v))) {
        Word.ROOM -> tr("Waiting for room")
        Word.NOW -> t.now?.takeIf { it.text.isNotBlank() }?.shown() ?: tr("Working")
        Word.PASSKEY -> "Passkey"
        Word.BACK -> t.remindAt?.let { tr("Back {when}", "when" to RemindTimes.text(it.toLong())) } ?: tr("Later")
        Word.LATER -> tr("Later")
        Word.NEXT_RUN -> nextRun(t)?.let { tr("Next run {when}", "when" to RemindTimes.text(it.toLong())) } ?: tr("Scheduled")
        Word.WORKFLOW -> tr("Scheduled")
        Word.LOGIN_EXPIRED -> tr("Login expired")
        Word.NO_MODEL -> tr("No model")
        Word.LIMIT -> "Limit"
        Word.TURN_FAILED -> tr("Turn failed")
        Word.ERROR -> tr("Error")
        Word.DONE -> tr("Done")
        Word.YOUR_TURN -> tr("Your turn")
        Word.NONE -> ""
    }
}
