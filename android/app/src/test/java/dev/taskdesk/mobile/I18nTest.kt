package dev.taskdesk.mobile

import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

/** The app's translations (I18n.kt): German from assets/i18n/de-*.json, English fallback, {marks}, ## contexts. */
class I18nTest {
    private val de = mapOf("Settings" to "Einstellungen", "Hi {name}" to "Hallo {name}", "Archive##verb" to "Archivieren")

    @Test fun translates() {
        assertEquals("Einstellungen", translate(Lang.DE, "Settings", de))
        assertEquals("Settings", translate(Lang.EN, "Settings", de))
        assertEquals("Not in the list", translate(Lang.DE, "Not in the list", de))
        assertEquals("Hallo Alice", translate(Lang.DE, "Hi {name}", de, "name" to "Alice"))
        assertEquals("Hi Alice", translate(Lang.EN, "Hi {name}", de, "name" to "Alice"))
        assertEquals("Archive", translate(Lang.EN, "Archive##verb", de))
        assertEquals("Archivieren", translate(Lang.DE, "Archive##verb", de))
        assertEquals("Unknown", translate(Lang.DE, "Unknown##x", de))
    }

    @Test fun everyDictionaryParses() {
        val dir = listOf(File("src/main/assets/i18n"), File("app/src/main/assets/i18n")).first { it.isDirectory }
        val all = dir.listFiles { f -> f.name.startsWith("de-") && f.name.endsWith(".json") }!!.flatMap { I18n.parse(it.readText()).entries }
        assertEquals("Einstellungen", all.first { it.key == "Settings" }.value)
        val esAll = dir.listFiles { f -> f.name.startsWith("es-") && f.name.endsWith(".json") }!!.flatMap { I18n.parse(it.readText()).entries }
        assertEquals("Ajustes", esAll.first { it.key == "Settings" }.value)
        assertEquals("Ajustes", translate(Lang.ES, "Settings", mapOf("Settings" to "Ajustes")))
        assertEquals("Archivar", translate(Lang.ES, "Archive##verb", mapOf("Archive##verb" to "Archivar")))
        val frAll = dir.listFiles { f -> f.name.startsWith("fr-") && f.name.endsWith(".json") }!!.flatMap { I18n.parse(it.readText()).entries }
        assertEquals("Paramètres", frAll.first { it.key == "Settings" }.value)
        assertEquals("Paramètres", translate(Lang.FR, "Settings", mapOf("Settings" to "Paramètres")))
        assertEquals("Archiver", translate(Lang.FR, "Archive##verb", mapOf("Archive##verb" to "Archiver")))
    }

    @Test fun pluralPicksTheSingularOnlyForOne() {
        assertEquals("1 login", plural("1 login", "{n} logins", 1))
        assertEquals("2 logins", plural("1 login", "{n} logins", 2))
        assertEquals("0 logins", plural("1 login", "{n} logins", 0))
        assertEquals("ended · 1 call", plural("ended · 1 call", "ended · {n} calls", 1L))
        assertEquals("Moved 3 items to Bank.", plural("Moved 1 item to {name}.", "Moved {n} items to {name}.", 3, "name" to "Bank"))
        assertEquals("Moved 1 item to Bank.", plural("Moved 1 item to {name}.", "Moved {n} items to {name}.", 1, "name" to "Bank"))
    }
}
