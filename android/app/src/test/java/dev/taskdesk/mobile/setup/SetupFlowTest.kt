package dev.taskdesk.mobile.setup

import dev.taskdesk.mobile.I18n
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** SetupFlow.kt against web/setupflow.cases.json (the test resources include web/): the screens, every path a phone can
 *  take with Back, the company and the phase bar, the words in the setup views and their German. The iPhone's
 *  SetupFlowTests check the same file. */
class SetupFlowTest {
    private val spec = Json.parseToJsonElement(javaClass.classLoader!!.getResource("setupflow.cases.json")!!.readText()).jsonObject
    private fun s(o: JsonObject, k: String) = o[k]!!.jsonPrimitive.content
    private val screens = spec["screens"]!!.jsonArray.map { it.jsonObject }

    private fun ctxOf(o: JsonObject) = SetupFlow.Ctx(
        app = o["app"]!!.jsonPrimitive.boolean, onServer = o["onServer"]!!.jsonPrimitive.boolean,
        computer = o["computer"]!!.jsonPrimitive.boolean, mac = o["mac"]!!.jsonPrimitive.boolean, bring = o["bring"]!!.jsonPrimitive.boolean,
        keys = o["keys"]!!.jsonPrimitive.boolean,
    )
    private fun bar(f: SetupFlow.Flow, c: SetupFlow.Ctx) = SetupFlow.phaseStates(f, c).joinToString(" ") { "${it.id}:${it.state}" }

    @Test
    fun screensAndPhases() {
        assertEquals(SetupFlow.PHONE, ctxOf(spec["phone"]!!.jsonObject))
        assertEquals(screens.map { s(it, "id") }, SetupFlow.SCREENS.map { it.id })
        for (o in screens) {
            val k = SetupFlow.screen(s(o, "id"))
            assertEquals(k.id, s(o, "code"), k.code)
            assertEquals(k.id, s(o, "phase"), k.phase)
            assertEquals(k.id, s(o, "title"), k.title)
            assertEquals(k.id, s(o, "primary"), k.primary)
            assertEquals(k.id, o["optional"]!!.jsonPrimitive.boolean, k.optional)
        }
        val phases = spec["phases"]!!.jsonArray.map { it.jsonObject }.map { SetupFlow.Phase(s(it, "id"), s(it, "label")) }
        assertEquals(phases, SetupFlow.PHASES)
    }

    @Test
    fun everyPath() {
        val paths = spec["paths"]!!.jsonArray.map { it.jsonObject }
        assertTrue(paths.size > 5)
        for ((n, p) in paths.withIndex()) {
            var ctx = ctxOf(p["ctx"]!!.jsonObject)
            var flow = SetupFlow.begin(ctx)
            assertEquals("path $n start", s(p, "start"), flow.at)
            assertEquals("path $n bar", s(p, "phases"), bar(flow, ctx))
            for ((i, st) in p["steps"]!!.jsonArray.map { it.jsonObject }.withIndex()) {
                val where = "path $n step $i"
                val r = SetupFlow.forward(flow, ctx, SetupFlow.answersOf(st["answers"]!!.jsonObject))
                assertEquals(where, st["connect"]?.jsonPrimitive?.boolean ?: false, r.connect)
                if (r.connect) ctx = ctx.copy(onServer = true)
                flow = r.flow
                assertEquals(where, s(st, "at"), flow.at)
                val back = st["back"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.content
                assertEquals(where + " back", back, if (SetupFlow.canBack(flow)) SetupFlow.back(flow).at else null)
                st["company"]?.let { assertEquals(where + " company", it.jsonPrimitive.content, SetupFlow.company(flow) ?: "") }
                assertEquals(where + " bar", s(st, "phases"), bar(flow, ctx))
            }
            assertEquals("path $n ends in the chat", SetupFlow.END, flow.at)
        }
    }

    private val brands = setOf("Claude", "ChatGPT", "Google Gemini")

    /** The words every phone screen shows besides its title and main button, plus the common ones. */
    private fun words(): List<String> = screens.filter { it["phone"]!!.jsonPrimitive.boolean }.flatMap { o -> o["words"]!!.jsonArray.map { it.jsonPrimitive.content } } +
        spec["common"]!!.jsonArray.map { it.jsonPrimitive.content }

    @Test
    fun everyWordShowsInTheSetupViews() {
        val dir = listOf(File("src/main/java/dev/taskdesk/mobile/setup"), File("app/src/main/java/dev/taskdesk/mobile/setup")).first { it.isDirectory }
        val src = dir.walk().filter { it.isFile && it.name.endsWith(".kt") }.joinToString("\n") { it.readText() }
        val missing = words().filter { w ->
            !src.contains("tr(\"$w\"") && !(w in brands && src.contains("\"$w\""))
        }
        assertEquals("Not in the setup views as tr(\"…\")", emptyList<String>(), missing)
    }

    @Test
    fun everyTextHasGerman() {
        val dir = listOf(File("src/main/assets/i18n"), File("app/src/main/assets/i18n")).first { it.isDirectory }
        val german = dir.listFiles { f -> f.name.startsWith("de-") && f.name.endsWith(".json") }!!
            .fold(mutableMapOf<String, String>()) { acc, f -> acc.apply { putAll(I18n.parse(f.readText())) } }
        val texts = screens.filter { it["phone"]!!.jsonPrimitive.boolean }.flatMap { listOf(s(it, "title"), s(it, "primary")) } +
            words() + SetupFlow.PHASES.map { it.label }
        val missing = texts.distinct().filter { it !in german && it !in brands }
        assertEquals("German missing for", emptyList<String>(), missing)
    }
    /** S5's Try again after a failed rent: S4 has the Back it had before the rent (web/setupflow.test.ts, retrace). */
    @Test fun tryAgainAfterAFailedRentKeepsBack() {
        val c = SetupFlow.PHONE
        var f = SetupFlow.begin(c)
        f = SetupFlow.forward(f, c, SetupFlow.Answers(where = "rent")).flow
        f = SetupFlow.forward(f, c, SetupFlow.Answers(host = "hetzner")).flow
        f = SetupFlow.forward(f, c, SetupFlow.Answers(byHand = false)).flow
        assertEquals("host-plan", f.at)
        val before = f.history
        val rented = SetupFlow.forward(f, c).flow
        assertEquals("progress", rented.at)
        assertEquals("renting is a commit", false, SetupFlow.canBack(rented))
        val again = SetupFlow.retrace(rented, c, "host-plan")
        assertEquals("host-plan", again.at)
        assertEquals(before, again.history)
        assertEquals("Back as S4 always goes: to the key", "host-key", SetupFlow.back(again).at)
        // Answers that do not lead there: no Back, as a jump with commit.
        val other = SetupFlow.forward(SetupFlow.begin(c), c, SetupFlow.Answers(where = "existing")).flow
        assertEquals(emptyList<String>(), SetupFlow.retrace(other, c, "host-plan").history)
    }
}
