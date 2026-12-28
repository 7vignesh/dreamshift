package dev.taskdesk.mobile.ui

import android.graphics.Bitmap
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import dev.taskdesk.mobile.Attachments
import dev.taskdesk.mobile.Cards
import dev.taskdesk.mobile.Media
import dev.taskdesk.mobile.Pairing
import dev.taskdesk.mobile.Stacks
import dev.taskdesk.mobile.api.Api
import dev.taskdesk.mobile.api.AskPage
import dev.taskdesk.mobile.api.CardFieldItem
import dev.taskdesk.mobile.api.CardQuestion
import dev.taskdesk.mobile.api.ChatEvent
import dev.taskdesk.mobile.api.Command
import dev.taskdesk.mobile.api.InputField
import dev.taskdesk.mobile.api.NextStep
import dev.taskdesk.mobile.api.Option
import dev.taskdesk.mobile.api.StackCard
import dev.taskdesk.mobile.api.StackDecision
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.ServerSocket
import kotlin.concurrent.thread

/**
 * Phase 3 of the chat test matrix (docs/chat-canary.md, #1058): loads `scripts/chat-canary.scenarios.json` directly
 * from test resources and renders every scenario's card, attachment, media preview and interaction through the real
 * Jetpack Compose UI (`OpenAskCard`, `OpenDoneCard`, `PastDoneCard`, `MediaList`, `RefText`, `Markdown`, `CardQA`).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ChatScenarioUiTest {
    @get:Rule
    val compose = createComposeRule()

    private val coveredIds = setOf(
        "text",
        "image-in",
        "file-in",
        "ask-single",
        "ask-multi",
        "ask-input",
        "ask-explain",
        "ask-fields",
        "ask-commands",
        "decisions-stack",
        "done-next",
        "media-out",
        "handover",
    )

    private fun noopActions(
        pick: (ChatEvent, List<Int>) -> Unit = { _, _ -> },
        explain: (String, Int, String?) -> Unit = { _, _, _ -> },
        run: (ChatEvent, Int) -> Unit = { _, _ -> },
        next: (ChatEvent, List<Int>) -> Unit = { _, _ -> },
        answer: (ChatEvent, String) -> Unit = { _, _ -> },
    ) = CardActions(
        pick = pick,
        explain = explain,
        remindOption = { _, _ -> },
        remindStep = {},
        run = run,
        next = next,
        todo = { _, _ -> },
        archive = {},
        openUrl = {},
        answer = answer,
    )

    /** The chat's reply box as a card sees it, in memory: its target and its text (ChatScreen's ComposerLink). */
    private class TestBox {
        var target by mutableStateOf<CardTarget?>(null)
        var draft = ""
        val link = ComposerLink(
            target = { target },
            set = { target = it },
            takeDraft = { if (target == null) "" else draft.trim().also { draft = "" } },
            restoreDraft = { draft = it },
            point = { target = it },
            putDraft = { draft = it },
            peek = { draft.trim() },
        )
        /** Send in the reply box: the text goes to the card the box points at (a form may point it at its next field
         *  meanwhile: that one stays, like ChatScreen). */
        fun send(text: String) {
            val t = target!!
            draft = ""
            t.send(text) { ok -> if (ok && target === t) target = null }
        }
    }

    private fun solidPngBytes(w: Int = 64, h: Int = 64, color: Int = 0xFF1E5ADC.toInt()): ByteArray {
        val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        bmp.eraseColor(color)
        val out = ByteArrayOutputStream()
        bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
        return out.toByteArray()
    }

    private fun startMediaServer(png: ByteArray): Pair<ServerSocket, Thread> {
        val ss = ServerSocket(0)
        val t = thread(isDaemon = true) {
            while (!ss.isClosed) {
                val sock = try { ss.accept() } catch (_: Exception) { break }
                try {
                    sock.soTimeout = 5000
                    val reader = sock.getInputStream().bufferedReader()
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                    }
                    val header = "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: ${png.size}\r\nConnection: close\r\n\r\n"
                    val out = sock.getOutputStream()
                    out.write(header.toByteArray())
                    out.write(png)
                    out.flush()
                } catch (_: Exception) {
                } finally {
                    runCatching { sock.close() }
                }
            }
        }
        return ss to t
    }

    @Test
    fun catalogCoverageMatchesSharedScenarios() {
        val raw = javaClass.classLoader!!.getResource("chat-canary.scenarios.json")!!.readText()
        val scenarios = Json.parseToJsonElement(raw).jsonObject["scenarios"]!!.jsonArray
        assertTrue("Expected at least 13 scenarios", scenarios.size >= 13)
        val ids = scenarios.map { it.jsonObject["id"]!!.jsonPrimitive.content }.toSet()
        val missing = ids - coveredIds
        assertTrue(
            "New scenario(s) in scripts/chat-canary.scenarios.json need Android UI coverage: ${missing.sorted().joinToString(", ")}",
            missing.isEmpty(),
        )
    }

    @Test
    fun textScenarioRendersMarkdownCodeAndDoneCard() {
        val done = ChatEvent(id = "ct3", kind = "done", summary = "text ok", nextSteps = emptyList())
        compose.setContent {
            DreamshiftTheme {
                Column {
                    Markdown("CANARY-TEXT-41\n\n```sh\necho canary\n```")
                    OpenDoneCard(done, noopActions())
                }
            }
        }
        compose.onNodeWithText("CANARY-TEXT-41", substring = true).assertIsDisplayed()
        compose.onNodeWithText("echo canary", substring = true).assertIsDisplayed()
        compose.onNodeWithText("text ok", substring = true).assertIsDisplayed()
    }

    @Test
    fun imageInAndFileInAttachmentsRender() {
        val msg = "[image #1] Read image and file.\n\nAttached files (open them with the Read tool):\n- /tmp/canary/red.png (image #1)\n- /tmp/canary/word.txt"
        val (body, files) = Attachments.split(msg)
        val refs = Attachments.imageRefs(msg)
        assertEquals(mapOf(1 to "/tmp/canary/red.png"), refs)
        assertEquals(listOf("/tmp/canary/red.png", "/tmp/canary/word.txt"), files)

        val done = ChatEvent(id = "ca2", kind = "done", summary = "Color: red · Word: ZEBRA-4417")
        compose.setContent {
            DreamshiftTheme {
                Column {
                    RefText(body, refs, files, LocalPalette.current.ink)
                    OpenDoneCard(done, noopActions())
                }
            }
        }
        compose.onNodeWithText("image #1").assertIsDisplayed()
        compose.onNodeWithText("ZEBRA-4417", substring = true).assertIsDisplayed()
    }

    @Test
    fun askSingleOptionTapTriggersPick() {
        var picked: List<Int>? = null
        val ask = ChatEvent(
            id = "cs2",
            kind = "ask",
            question = "Canary: pick a fruit",
            options = listOf(
                Option(label = "Apple", reply = "Apple"),
                Option(label = "Pear", reply = "Pear"),
                Option(label = "Plum", reply = "Plum"),
            ),
        )
        compose.setContent {
            DreamshiftTheme {
                OpenAskCard(ask, noopActions(pick = { _, indices -> picked = indices }))
            }
        }
        compose.onNodeWithText("Canary: pick a fruit", substring = true).assertIsDisplayed()
        compose.onNodeWithText("Pear").performClick()
        assertEquals(listOf(1), picked)
    }

    @Test
    fun askMultiSelectAndSendCombinedPicks() {
        var picked: List<Int>? = null
        val ask = ChatEvent(
            id = "cm2",
            kind = "ask",
            multi = true,
            question = "Canary: pick colors",
            options = listOf(
                Option(label = "Red", reply = "Red"),
                Option(label = "Green", reply = "Green"),
                Option(label = "Blue", reply = "Blue"),
            ),
        )
        compose.setContent {
            DreamshiftTheme {
                OpenAskCard(ask, noopActions(pick = { _, indices -> picked = indices }))
            }
        }
        // Send is there before the first tick (greyed out), so a tick never moves the options.
        compose.onNodeWithText("Send").assertIsDisplayed().assertIsNotEnabled()
        compose.onNodeWithText("Red").performClick()
        compose.onNodeWithText("Blue").performClick()
        compose.onNodeWithText("Send 2").assertIsDisplayed().performClick()
        assertEquals(listOf(0, 2), picked)
    }

    @Test
    fun askInputShowsWrittenAnswerHint() {
        val askInput = ChatEvent(
            id = "ci2",
            kind = "ask",
            question = "Canary: type the code",
            input = InputField(placeholder = "Code"),
            options = emptyList(),
        )
        var answered: String? = null
        val box = TestBox()
        compose.setContent {
            DreamshiftTheme {
                OpenAskCard(askInput, noopActions(answer = { _, text -> answered = text }), link = box.link)
            }
        }
        // The card wants text: its foot points the chat's reply box at it, no field on the card.
        compose.onNodeWithText("Write your answer").assertIsDisplayed().performClick()
        compose.waitForIdle()
        assertEquals("Your answer · Canary: type the code", box.target?.label)
        box.send("CODE-77")
        assertEquals("CODE-77", answered)
    }

    @Test
    fun askFieldsFillAndSubmitFormattedReply() {
        var sentAnswer: String? = null
        val askForm = ChatEvent(
            id = "cf2",
            kind = "ask",
            question = "Canary: fill the form",
            fields = listOf(
                CardFieldItem(label = "Workspace", placeholder = "Name"),
                CardFieldItem(label = "Code", placeholder = "1234", kind = "code"),
            ),
            options = emptyList(),
        )
        val box = TestBox()
        compose.setContent {
            DreamshiftTheme {
                OpenAskCard(askForm, noopActions(answer = { _, text -> sentAnswer = text }), link = box.link)
            }
        }
        compose.onNodeWithText("Canary: fill the form", substring = true).assertIsDisplayed()
        // Since #5713 each row holds its own text field (a mic on its right) and the reply box below writes to the same
        // value. The box points at the first empty field once the card is there.
        compose.waitForIdle()
        assertEquals("Field 1 of 2 · Workspace", box.target?.label)
        // Typed into the first field itself; its Next (Enter) moves the focus on, and the box follows to the second field.
        val inputs = compose.onAllNodes(hasSetTextAction())
        inputs[0].performTextInput("ACME-71")
        inputs[0].performImeAction()
        compose.waitForIdle()
        assertEquals("Field 2 of 2 · Code", box.target?.label)
        compose.onNodeWithText("ACME-71").assertIsDisplayed()
        // Focusing a filled row points the box back at it.
        inputs[0].performSemanticsAction(SemanticsActions.RequestFocus)
        compose.waitForIdle()
        assertEquals("Field 1 of 2 · Workspace", box.target?.label)
        inputs[1].performSemanticsAction(SemanticsActions.RequestFocus)
        compose.waitForIdle()
        assertEquals("Field 2 of 2 · Code", box.target?.label)
        // The reply box writes the last field; after it a card without options sends every value at once.
        box.send("PIN-4092")
        assertTrue("Expected Workspace: ACME-71 in form reply, got: $sentAnswer", sentAnswer?.contains("Workspace: ACME-71") == true)
        assertTrue("Expected Code: PIN-4092 in form reply, got: $sentAnswer", sentAnswer?.contains("Code: PIN-4092") == true)
    }

    @Test
    fun askCommandRunTriggersAction() {
        var ran: Pair<String, Int>? = null
        val askCmd = ChatEvent(
            id = "cc2",
            kind = "ask",
            question = "Canary: run the check",
            options = emptyList(),
            commands = listOf(Command(label = "Echo canary", command = "echo CMD-OK-8412")),
        )
        compose.setContent {
            DreamshiftTheme {
                OpenAskCard(askCmd, noopActions(run = { ev, idx -> ran = ev.id to idx }))
            }
        }
        compose.onNodeWithText("Echo canary").assertIsDisplayed()
        compose.onNodeWithText("echo CMD-OK-8412").assertIsDisplayed()
        // The command is a row of the card's list: a tap runs it.
        compose.onNodeWithText("Echo canary").performClick()
        assertEquals("cc2" to 0, ran)
    }

    @Test
    fun decisionStackPickAdvancesAndFlushes() {
        val picks = mutableListOf<Pair<String, Int>>()
        var flushed = false
        var stackState by mutableStateOf(
            ChatEvent(
                id = "cst2",
                kind = "stack",
                title = "Canary stack",
                cards = listOf(
                    StackCard(
                        id = "pr-1",
                        rev = 1,
                        state = "open",
                        question = "Merge PR #1?",
                        explain = "Small docs fix.",
                        options = listOf(
                            Option(label = "Merge", reply = "MERGE-PR-1"),
                            Option(label = "Hold", reply = "HOLD-PR-1"),
                        ),
                    ),
                    StackCard(
                        id = "pr-2",
                        rev = 1,
                        state = "open",
                        question = "Merge PR #2?",
                        explain = "Small test fix.",
                        options = listOf(
                            Option(label = "Merge", reply = "MERGE-PR-2"),
                            Option(label = "Hold", reply = "HOLD-PR-2"),
                        ),
                    ),
                ),
            ),
        )
        val actions = StackActions(
            pick = { _, card, option, _, _, done ->
                picks.add(card.id to option)
                val opt = card.options[option]
                val now = System.currentTimeMillis().toDouble()
                stackState = stackState.copy(
                    cards = stackState.cards.orEmpty().map { c ->
                        if (c.id == card.id) {
                            c.copy(
                                state = "decided",
                                decision = StackDecision(option = option, label = opt.label, reply = opt.reply, at = now, sent = false),
                            )
                        } else {
                            c
                        }
                    },
                )
                done(Stacks.PickOutcome.Ok)
            },
            undo = { _, _, done -> done(null, null) },
            openUrl = {},
            flush = { _, done ->
                flushed = true
                stackState = stackState.copy(
                    cards = stackState.cards.orEmpty().map { c ->
                        c.decision?.let { d -> c.copy(decision = d.copy(sent = true)) } ?: c
                    },
                )
                done(true, null)
            },
        )
        compose.setContent {
            DreamshiftTheme {
                StackDockCard(stackState, actions)
            }
        }
        compose.onNodeWithText("Canary stack").assertIsDisplayed()
        compose.onNodeWithText("Merge PR #1?", substring = true).assertIsDisplayed()
        // Older stacks' plain words show inside the card's text, no panel to open.
        compose.onNodeWithText("Small docs fix.", substring = true).assertIsDisplayed()
        compose.onNodeWithText("Merge").performClick()

        compose.onNodeWithText("Merge PR #2?", substring = true).assertIsDisplayed()
        compose.onNodeWithText("Hold").performClick()

        compose.onNodeWithText("Send now").assertIsDisplayed().performClick()
        assertEquals(listOf("pr-1" to 0, "pr-2" to 1), picks)
        assertTrue("Expected Send now to trigger flush", flushed)
    }

    @Test
    fun askExplainShowsCardAnswerOpensAskFieldAndStillAllowsPick() {
        var explained: Triple<String, Int, String?>? = null
        var picked: List<Int>? = null
        val ask = ChatEvent(
            id = "ce2",
            kind = "ask",
            question = "Canary: which plan?",
            options = listOf(
                Option(label = "Plan A", reply = "Plan A"),
                Option(label = "Plan B", reply = "Plan B"),
            ),
            qa = listOf(
                CardQuestion(id = "q1", q = "What is Plan A?", option = 0, a = "Plan A includes EXPLAIN-OK-62."),
            ),
        )
        val box = TestBox()
        compose.setContent {
            DreamshiftTheme {
                OpenAskCard(
                    ask,
                    noopActions(
                        pick = { _, indices -> picked = indices },
                        explain = { id, idx, text -> explained = Triple(id, idx, text) },
                    ),
                    link = box.link,
                )
            }
        }
        // Existing card_answer renders inline inside the open card
        compose.onNodeWithText("EXPLAIN-OK-62", substring = true).assertIsDisplayed()

        // Tap "?" on the first option: the chat's reply box asks about it; its text goes to the explain route
        compose.onAllNodesWithContentDescription("Ask about this option")[0].performClick()
        compose.waitForIdle()
        assertEquals("Question on option 1 · Plan A", box.target?.label)
        box.send("More details?")
        assertEquals(Triple("ce2", 0, "More details?"), explained)

        // Card stays open and still accepts the pick
        compose.onNodeWithText("Plan A").performClick()
        assertEquals(listOf(0), picked)
    }

    @Test
    fun askFieldWithOptionsPickSendsTheBoxTextAsTheFieldsValue() {
        var answered: String? = null
        var picked: List<Int>? = null
        val ask = ChatEvent(
            id = "cfo",
            kind = "ask",
            question = "Canary: which region?",
            fields = listOf(CardFieldItem(label = "Account")),
            options = listOf(Option(label = "EU", reply = "EU"), Option(label = "US", reply = "US")),
        )
        val box = TestBox()
        compose.setContent {
            DreamshiftTheme {
                OpenAskCard(ask, noopActions(pick = { _, i -> picked = i }, answer = { _, text -> answered = text }), link = box.link)
            }
        }
        compose.waitForIdle()
        assertEquals("Field 1 of 1 · Account", box.target?.label)
        box.draft = "acme"
        compose.onNodeWithText("US").performClick()
        assertEquals("Account: acme\nUS", answered)
        assertEquals(null, picked)
    }

    @Test
    fun askSkipTakesTheReplyBoxTextAlong() {
        var skipped: Pair<String, String>? = null
        val ask = ChatEvent(
            id = "csk",
            kind = "ask",
            question = "Canary: deploy now?",
            options = listOf(Option(label = "Yes", reply = "Yes"), Option(label = "No", reply = "No")),
        )
        val box = TestBox()
        compose.setContent {
            DreamshiftTheme {
                OpenAskCard(ask, CardActions(
                    pick = { _, _ -> }, explain = { _, _, _ -> }, remindOption = { _, _ -> }, remindStep = {}, run = { _, _ -> },
                    next = { _, _ -> }, todo = { _, _ -> }, archive = {}, openUrl = {},
                    skip = { c, note -> skipped = c.id to note },
                ), link = box.link)
            }
        }
        compose.onNodeWithText("Question or instructions").performClick()
        compose.waitForIdle()
        assertEquals("Question or instructions · Canary: deploy now?", box.target?.label)
        box.draft = "after lunch"
        compose.onNodeWithText("Skip").performClick()
        assertEquals("csk" to "after lunch", skipped)
        assertEquals(null, box.target)
    }

    @Test
    fun askPagesOtherIsWrittenInTheReplyBox() {
        var sent: String? = null
        val ask = ChatEvent(
            id = "cpg",
            kind = "ask",
            question = "Canary: which color?",
            options = listOf(Option(label = "Red", reply = "Red"), Option(label = "Blue", reply = "Blue")),
            more = listOf(AskPage(question = "Canary: which size?", options = listOf(Option(label = "S", reply = "S"), Option(label = "L", reply = "L")))),
        )
        val box = TestBox()
        compose.setContent {
            DreamshiftTheme {
                OpenAskCard(ask, noopActions(answer = { _, text -> sent = text }), link = box.link)
            }
        }
        compose.onNodeWithContentDescription("Question 1 of 2").assertIsDisplayed()
        compose.onNodeWithText("Blue").performClick()
        compose.onNodeWithText("Next").performClick()
        compose.onNodeWithContentDescription("Question 2 of 2").assertIsDisplayed()
        compose.onNodeWithText("Other").performClick()
        compose.waitForIdle()
        assertEquals("Your answer · Canary: which size?", box.target?.label)
        // Sending the reply box writes Other and, on the last question, submits every answer together.
        box.send("XL")
        compose.waitForIdle()
        assertTrue("Expected both answers, got: $sent", sent?.contains("→ Blue") == true && sent?.contains("→ XL") == true)
    }

    @Test
    fun doneNextStepRowStartsIt() {
        var nextPicked: List<Int>? = null
        val done = ChatEvent(
            id = "cn2",
            kind = "done",
            summary = "next step test",
            nextSteps = listOf(NextStep(label = "Send the code", kind = "here", reply = "NEXT-STEP-5521")),
        )
        compose.setContent {
            DreamshiftTheme {
                OpenDoneCard(done, noopActions(next = { _, indices -> nextPicked = indices }))
            }
        }
        // A tap on the row starts that step at once; the foot's main button starts the first step too.
        compose.onNodeWithText("Send the code").performClick()
        assertEquals(listOf(0), nextPicked)
        nextPicked = null
        compose.onNodeWithText("Start: Send the code").assertIsDisplayed().performClick()
        assertEquals(listOf(0), nextPicked)
    }

    @Test
    fun doneTickTwoStepsAndStartBoth() {
        var nextPicked: List<Int>? = null
        val done = ChatEvent(
            id = "cn3",
            kind = "done",
            summary = "two steps",
            nextSteps = listOf(
                NextStep(label = "Write the tests", kind = "here", reply = "tests"),
                NextStep(label = "Open the PR", kind = "here", reply = "pr"),
            ),
        )
        compose.setContent {
            DreamshiftTheme {
                OpenDoneCard(done, noopActions(next = { _, indices -> nextPicked = indices }))
            }
        }
        val boxes = compose.onAllNodes(androidx.compose.ui.test.isToggleable())
        boxes[0].performClick()
        boxes[1].performClick()
        compose.onNodeWithText("Start 2 steps").assertIsDisplayed().performClick()
        assertEquals(listOf(0, 1), nextPicked)
    }

    @Test
    fun doneInstructionsWithNothingTickedIsAPlainMessage() {
        var noted: Pair<List<Int>, String>? = null
        val done = ChatEvent(
            id = "cn4",
            kind = "done",
            summary = "instructions",
            nextSteps = listOf(NextStep(label = "Write the tests", kind = "here", reply = "tests")),
        )
        val box = TestBox()
        compose.setContent {
            DreamshiftTheme {
                OpenDoneCard(done, CardActions(
                    pick = { _, _ -> }, explain = { _, _, _ -> }, remindOption = { _, _ -> }, remindStep = {}, run = { _, _ -> },
                    next = { _, _ -> }, todo = { _, _ -> }, archive = {}, openUrl = {},
                    nextNote = { _, indices, note -> noted = indices to note },
                ), link = box.link)
            }
        }
        compose.onNodeWithText("Question or instructions").performClick()
        compose.waitForIdle()
        assertEquals("Question or instructions · Done", box.target?.label)
        // Nothing ticked: the card takes nothing and the reply box sends the text as a normal message.
        assertTrue(box.target!!.asMessage())
        // With a step ticked the text starts it as its note.
        compose.onAllNodes(androidx.compose.ui.test.isToggleable())[0].performClick()
        compose.waitForIdle()
        assertEquals(false, box.target!!.asMessage())
        box.send("use vitest")
        compose.waitForIdle()
        assertEquals(listOf(0) to "use vitest", noted)
        assertEquals(null, box.target)
    }

    @Test
    fun mediaOutLoadsImagePreviewAndOpensViewer() {
        val (server, _) = startMediaServer(solidPngBytes())
        val cacheDir = File.createTempFile("td-media-test", "").apply { delete(); mkdirs() }
        try {
            val loader = MediaLoader(Api(Pairing(host = "127.0.0.1", port = server.localPort, token = "tok")), cacheDir)
            val done = ChatEvent(
                id = "cmo2",
                kind = "done",
                summary = "media ok",
                media = listOf("/tmp/canary/canary.png"),
            )
            compose.setContent {
                DreamshiftTheme {
                    CompositionLocalProvider(LocalMedia provides loader) {
                        Column {
                            MediaList(Media.of(done))
                            OpenDoneCard(done, noopActions())
                        }
                    }
                }
            }
            compose.waitUntil(timeoutMillis = 5_000) {
                compose.onAllNodesWithContentDescription("canary.png").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithContentDescription("canary.png").assertIsDisplayed().performClick()
            compose.onNodeWithContentDescription("Close").assertIsDisplayed().performClick()
            compose.onNodeWithText("media ok", substring = true).assertIsDisplayed()
        } finally {
            runCatching { server.close() }
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun handoverRendersPastAndCurrentDoneCardsWithCodeWord() {
        val pastDone = ChatEvent(id = "ch2", kind = "done", summary = "noted")
        val finalDone = ChatEvent(id = "ch5", kind = "done", summary = "The code word is ORCA-5150.")
        compose.setContent {
            DreamshiftTheme {
                Column {
                    PastDoneCard(pastDone, null)
                    OpenDoneCard(finalDone, noopActions())
                }
            }
        }
        compose.onNodeWithText("noted", substring = true).assertIsDisplayed()
        compose.onNodeWithText("ORCA-5150", substring = true).assertIsDisplayed()
    }
}
