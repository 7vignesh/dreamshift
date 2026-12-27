package dev.taskdesk.mobile

import java.text.Normalizer

/**
 * Typed text as the app reads it (web/textin.ts, the same rule and cases: web/textin.cases.json, TextInTest). A
 * Chinese, Japanese or Korean keyboard types full-width signs, its own list comma and full stop (、。) and the long
 * vowel mark ー on the minus key. What the person wrote is kept and shown as typed; only a copy is made plain where the
 * app understands text (a code, a command, a number, a trigger).
 */
object TextIn {
    private val LONG_VOWEL_DASH = Regex("(?<=[!-~])ー(?=[!-~])")
    private val NUMBER = Regex("^[+-]?(\\d+(\\.\\d*)?|\\.\\d+)$")

    /** The ASCII form for parsing only: NFKC, then 、 as ",", 。 as "." and ー between two ASCII signs as "-". */
    fun plain(s: String): String =
        Normalizer.normalize(s, Normalizer.Form.NFKC)
            .replace('、', ',')
            .replace('。', '.')
            .replace(LONG_VOWEL_DASH, "-")

    /** A number typed in a field ("80", "８０", "１２．５"); null when it is no plain decimal number. */
    fun parseNumber(s: String): Double? {
        val t = plain(s).trim()
        if (!NUMBER.matches(t)) return null
        return t.toDoubleOrNull()
    }
}
