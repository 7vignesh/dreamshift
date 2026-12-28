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

    /**
     * Scripts written without spaces between words (Chinese, Japanese, Thai, Lao, Khmer, Burmese), as web/textin.ts
     * UNSPACED. Java's regex knows scripts, not Script_Extensions, so the shared marks ー and 々 are named.
     */
    private val UNSPACED = Regex("[\\p{IsHan}\\p{IsHiragana}\\p{IsKatakana}\\p{IsThai}\\p{IsLao}\\p{IsKhmer}\\p{IsMyanmar}\\u3005\\u30fc]")
    // (?U): \s also takes the ideographic space U+3000, as in JavaScript.
    private val SPACE_OR_SIGN = Regex("(?U)[\\s\\p{P}]")
    private const val NAME = "[\\p{L}\\p{M}\\p{N}\\u200c\\u200d_-]"

    /** Whether text[i] stands at the start of a word: the start, or after a space, a punctuation sign or a letter of a
     *  script without spaces. */
    fun wordStart(text: String, i: Int): Boolean {
        if (i <= 0) return true
        val cp = Character.codePointBefore(text, i)
        val prev = String(Character.toChars(cp))
        return SPACE_OR_SIGN.matches(prev) || UNSPACED.matches(prev)
    }

    data class Trigger(val start: Int, val query: String)

    /** A trigger sign ("@" for a folder, ";" for a snippet, also "＠" and "；") typed right before `caret` at the start
     *  of a word, with up to `max` name letters after it; null otherwise. */
    fun triggerAt(text: String, caret: Int, sign: String, max: Int = 40): Trigger? {
        val before = text.substring(0, caret)
        val query = if (max > 0) Regex("$NAME{0,$max}$").find(before)?.value.orEmpty() else ""
        val start = caret - query.length - 1
        if (start < 0 || plain(before.substring(start, start + 1)) != sign || !wordStart(before, start)) return null
        return Trigger(start, query)
    }

    /** The reply box's text as a command draft (web/textin.ts slashDraft): when it starts with a slash as any keyboard
     *  types it ("/", "／", or "・" and "、" before an ASCII name or nothing yet), the text with "/" there and the name
     *  plain; else null. */
    fun slashDraft(draft: String): String? {
        val head = draft.takeWhile { !it.isWhitespace() }
        if (head.isEmpty()) return null
        val signLen = Character.charCount(head.codePointAt(0))
        val sign = head.substring(0, signLen)
        val name = plain(head.substring(signLen))
        val lead = plain(sign)
        val ascii = name.all { it in '!'..'~' }
        if (lead == "/" || ((lead == "・" || sign == "、") && ascii)) return "/" + name + draft.substring(head.length)
        return null
    }
}
