package dev.taskdesk.mobile

import android.os.LocaleList
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.Charset
import java.nio.charset.CodingErrorAction

/**
 * The text of a CSV file picked for the to-do import (ui/TodoSettings.kt), the rule of web/csvtext.ts with the cases of
 * web/csvtext.cases.json (CsvTextTest; the iPhone's CsvText.swift runs them too). A byte order mark decides first
 * (UTF-8, or UTF-16 as Excel's "Unicode Text" writes it). Without one, valid UTF-8 is UTF-8 and anything else is
 * Windows-1252: Excel on Windows saves "CSV (Comma delimited)" in the system's code page. Excel on a Japanese, Chinese
 * or Korean Windows saves in that region's code page instead: when the person's languages ask for one of them, it is
 * tried before Windows-1252 (.claude/rules/todos-issues.md).
 */
object CsvText {
    private val WINDOWS_1252: Charset = Charset.forName("windows-1252")

    /** A language's code page (the names Java and Android know it by, Windows' own first) and the letters its text has. */
    private class Regional(val lang: Regex, val charsets: List<String>, val letters: Regex)

    private val REGIONAL = listOf(
        Regional(Regex("^ja(-|$)", RegexOption.IGNORE_CASE), listOf("windows-31j", "MS932", "Shift_JIS"), Regex("[\\p{IsHan}\\p{IsHiragana}\\p{IsKatakana}]")),
        Regional(Regex("^ko(-|$)", RegexOption.IGNORE_CASE), listOf("x-windows-949", "windows-949", "MS949", "EUC-KR"), Regex("\\p{IsHangul}")),
        Regional(Regex("^zh-(hant|tw|hk|mo)(-|$)", RegexOption.IGNORE_CASE), listOf("x-windows-950", "Big5"), Regex("\\p{IsHan}")),
        Regional(Regex("^zh(-|$)", RegexOption.IGNORE_CASE), listOf("GB18030"), Regex("\\p{IsHan}")),
    )

    /** A CJK letter: the scripts, and the long vowel mark ー inside katakana words (as web/csvtext.ts). */
    private val CJK_LETTER = Regex("[\\p{IsHan}\\p{IsHiragana}\\p{IsKatakana}\\p{IsHangul}\\u30fc]")

    private fun strict(charset: Charset, b: ByteArray, skip: Int = 0): String? = try {
        charset.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
            .decode(ByteBuffer.wrap(b, skip, b.size - skip))
            .toString()
    } catch (_: CharacterCodingException) {
        null
    }

    private fun charset(names: List<String>): Charset? =
        names.firstNotNullOfOrNull { runCatching { Charset.forName(it) }.getOrNull() }

    /** Whether the CJK letters stand in words: at least half of them next to another one. A Windows-1252 file often
     *  decodes without an error in these code pages too, but then each accented letter turns into one CJK letter between
     *  Latin ones ("Äpfel" as "훡fel"). */
    private fun inWords(text: String): Boolean {
        val chars = text.codePoints().toArray().map { String(Character.toChars(it)) }
        val isLetter = { i: Int -> i in chars.indices && CJK_LETTER.matches(chars[i]) }
        var letters = 0
        var joined = 0
        for (i in chars.indices) {
            if (!isLetter(i)) continue
            letters++
            if (isLetter(i - 1) || isLetter(i + 1)) joined++
        }
        return letters > 0 && joined * 2 >= letters
    }

    /** GB18030 reads nearly any byte pair as a hanzi. Chinese text is mostly in its GB2312 block (both bytes 0xA1 and
     *  up); a Latin text's accented letters are followed by ASCII. */
    private fun mostlyGb2312(b: ByteArray): Boolean {
        var pairs = 0
        var gb = 0
        var i = 0
        while (i < b.size) {
            val x = b[i].toInt() and 0xFF
            if (x >= 0x80) {
                pairs++
                if (x >= 0xA1 && (b.getOrNull(i + 1)?.toInt()?.and(0xFF) ?: 0) >= 0xA1) gb++
                i++
            }
            i++
        }
        return pairs > 0 && gb * 5 >= pairs * 4
    }

    private fun regional(b: ByteArray, languages: List<String>): String? {
        val tried = mutableSetOf<Regional>()
        for (l in languages) {
            val r = REGIONAL.firstOrNull { it.lang.containsMatchIn(l) } ?: continue
            if (!tried.add(r)) continue
            val cs = charset(r.charsets) ?: continue
            val text = strict(cs, b) ?: continue
            if ('\uFFFD' in text || !r.letters.containsMatchIn(text) || !inWords(text)) continue
            if (r.charsets.first() == "GB18030" && !mostlyGb2312(b)) continue
            return text
        }
        return null
    }

    /** The person's languages, most wanted first. */
    private fun ownLanguages(): List<String> = LocaleList.getDefault().toLanguageTags().split(",").filter { it.isNotBlank() }

    fun decode(b: ByteArray, languages: List<String> = ownLanguages()): String {
        val u = { i: Int -> b[i].toInt() and 0xFF }
        if (b.size >= 2 && u(0) == 0xFF && u(1) == 0xFE) return String(b, 2, b.size - 2, Charsets.UTF_16LE)
        if (b.size >= 2 && u(0) == 0xFE && u(1) == 0xFF) return String(b, 2, b.size - 2, Charsets.UTF_16BE)
        val skip = if (b.size >= 3 && u(0) == 0xEF && u(1) == 0xBB && u(2) == 0xBF) 3 else 0
        return strict(Charsets.UTF_8, b, skip) ?: regional(b, languages) ?: String(b, WINDOWS_1252)
    }
}
