package dev.taskdesk.mobile

/** The first character of a name for a badge, an emoji kept whole (web team.ts firstChar); "" for an empty name. */
fun firstChar(text: String?): String {
    val s = text.orEmpty().trim()
    return if (s.isEmpty()) "" else s.substring(0, s.offsetByCodePoints(0, 1))
}
