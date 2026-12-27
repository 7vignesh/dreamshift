package dev.taskdesk.mobile

import androidx.compose.runtime.mutableStateMapOf

/**
 * Dictations into a box (a task's reply box, or [RecordOwner.NEW_TASK]) whose text could not be written down: an upload
 * or server error, or it took too long. The recording stays with its error; Try again writes it down once more and ×
 * drops it (iPhone DictationJobs, web voicetext.ts `retryFailed`, #3122). In memory only, not across an app restart.
 * A new recording of the same box keeps the error and Try again. Pure, tested (FailedDictationsTest).
 */
class FailedDictations {
    private class Failed(val error: String, val recordings: List<ByteArray>)
    private val failed = mutableStateMapOf<String, Failed>()

    /** A recording of `box` failed with `error`: it waits for Try again behind the box's earlier failed ones. */
    fun fail(box: String, error: String, wav: ByteArray) {
        failed[box] = Failed(error, failed[box]?.recordings.orEmpty() + listOf(wav))
    }

    /** The error shown above the box, while a failed recording waits. */
    fun error(box: String): String? = failed[box]?.error

    /** Try again: the box's failed recordings, in the order they were made. The error goes with them. */
    fun retry(box: String): List<ByteArray> = failed.remove(box)?.recordings.orEmpty()

    /** × on the error: the box's failed recordings are dropped. */
    fun clear(box: String) { failed.remove(box) }
}
