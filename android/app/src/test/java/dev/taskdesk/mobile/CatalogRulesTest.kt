package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.ApiException
import dev.taskdesk.mobile.api.CatalogAnswer
import dev.taskdesk.mobile.api.CatalogAuth
import dev.taskdesk.mobile.api.CatalogItem
import dev.taskdesk.mobile.api.CatalogKey
import dev.taskdesk.mobile.api.CatalogQuery
import dev.taskdesk.mobile.api.CatalogVar
import dev.taskdesk.mobile.api.ConnectAnswer
import dev.taskdesk.mobile.api.ConnectMissing
import dev.taskdesk.mobile.api.ConnectRequest
import dev.taskdesk.mobile.api.missingOf
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** Settings › Connectors' catalog (docs/connectors-catalog.md): the API's answer, neutral sources, the form, Connect. */
class CatalogRulesTest {
    @Before fun reset() = Demo.reset()

    @Test fun parsesTheCatalogAnswer() {
        val a = CatalogRules.parse(
            """
            {"total":20418,"facets":{"source":{"dreamshift":14,"team":1,"github":9000,"registry":11000},"kind":{"oauth":15210,"key":3100},"category":{"code":1240}},
             "entries":[{"id":"com.example/maps","name":"maps","title":"Maps","about":"Places","publisher":null,"icon":null,"category":"data",
               "source":"github","stars":870,"auth":{"kind":"key","keys":[{"name":"MAPS_KEY","label":"API key","help":"Account › Keys","url":"https://example.com/keys"}]},
               "vars":[{"name":"REGION","label":"Region","required":true,"default":null}],"accounts":true,"tools":null,"connected":[],
               "registryName":"com.example/maps","note":"Needs a paid plan","extra":"ignored"}],
             "next":"50","indexing":true}
            """.trimIndent(),
        )
        assertEquals(20418, a.total)
        assertEquals(9000, a.facets.source["github"])
        val e = a.entries.single()
        assertNull(e.publisher)
        assertNull(e.tools)
        assertEquals(870, e.stars)
        assertEquals("MAPS_KEY", e.auth.keys.single().name)
        assertNull(e.vars.single().default)
        assertTrue(e.accounts)
        assertEquals("50", a.next)
        assertTrue(a.indexing)
        assertNull(a.warning)
        // An empty or older answer still reads.
        assertEquals(CatalogAnswer(), CatalogRules.parse("{}"))
    }

    @Test fun queryPathSendsCommaListsAndTheCursor() {
        assertEquals("/api/connectors/catalog", CatalogQuery().path())
        val q = CatalogQuery(q = " a b ", source = setOf("team", "dreamshift"), kind = setOf("key"))
        assertEquals("/api/connectors/catalog?q=a+b&source=dreamshift%2Cteam&kind=key&cursor=50", q.path("50"))
        assertTrue(q.filtered)
        assertFalse(CatalogQuery().filtered)
        // One "Sign-in" chip: oauth asks for cimd too, and its count holds both.
        assertEquals("/api/connectors/catalog?kind=cimd%2Coauth", CatalogQuery(kind = setOf("oauth")).path())
        assertEquals(mapOf("key" to 2, "oauth" to 5), CatalogRules.kindCounts(mapOf("oauth" to 3, "cimd" to 2, "key" to 2)))
    }

    @Test fun sourcesAreNeutralAndComeFromTheFacets() {
        val gh = CatalogItem(id = "x", title = "X", source = "github")
        assertEquals("GitHub's MCP Registry", CatalogRules.sourceLabel("github"))
        assertEquals("Set up by Dreamshift", CatalogRules.sourceLabel("dreamshift"))
        // A source the app does not know yet still shows, as it is.
        assertEquals("Verified", CatalogRules.sourceLabel("verified"))
        assertTrue(CatalogRules.sourceNote(gh)!!.startsWith("GitHub picks these entries"))
        assertNull(CatalogRules.sourceNote(gh.copy(source = "team")))
        // The sheet's one note: the entry's own, the source's, then No guarantee.
        assertEquals(listOf("Needs a paid plan", CatalogRules.sourceNote(gh), CatalogRules.noGuarantee()), CatalogRules.notes(gh.copy(note = "Needs a paid plan")))
        assertTrue(CatalogRules.noGuarantee().startsWith("No guarantee"))
        // Chips: the facets' keys, known ones in order, then the rest by count; empty ones only while picked.
        val chips = CatalogRules.chips(mapOf("registry" to 5, "dreamshift" to 14, "github" to 0, "more" to 3), CatalogRules.SOURCES, setOf("github"))
        assertEquals(listOf("dreamshift" to 14, "github" to 0, "registry" to 5, "more" to 3), chips)
        // Popular (Results with a search), then the official registry's entries apart; a connected one stays in place.
        val on = CatalogItem(id = "c", source = "github", connected = listOf("c"))
        val list = listOf(gh, CatalogItem(id = "r", source = "registry"), on, CatalogItem(id = "d", source = "dreamshift"))
        assertEquals(listOf("main" to listOf("x", "c", "d"), "registry" to listOf("r")), CatalogRules.groups(list, searching = true).map { it.id to it.entries.map { e -> e.id } })
        assertEquals(listOf("Results", "Official MCP Registry"), CatalogRules.groups(list, searching = true).map { it.title })
        assertEquals(listOf("Popular"), CatalogRules.groups(listOf(gh), searching = false).map { it.title })
        assertEquals("1.2K", CatalogRules.stars(1234))
        assertEquals("18.4K", CatalogRules.stars(18_400))
        assertEquals("950", CatalogRules.stars(950))
        assertNull(CatalogRules.stars(null))
        // A row's second line is what it does (no source, no sign-in kind); the sheet says "950 on GitHub".
        assertEquals("Maps", CatalogRules.rowLine(gh.copy(about = "Maps", publisher = dev.taskdesk.mobile.api.CatalogPublisher("Example", "example.com"))))
        assertEquals("", CatalogRules.rowLine(gh.copy(publisher = dev.taskdesk.mobile.api.CatalogPublisher("Example", "example.com"))))
        assertEquals("950 on GitHub", CatalogRules.starsLine(950))
        assertEquals("48.2K on GitHub", CatalogRules.starsLine(48_200))
        assertEquals("Sign-in", CatalogRules.kindLabel("cimd"))
        assertEquals("Own app", CatalogRules.kindLabel("oauth-app"))
    }

    /** Another account (web/connectorBrowse.test.ts, the same cases). */
    @Test fun anotherAccountNeedsItsOwnName() {
        val key = CatalogAuth("key", listOf(CatalogKey("API_KEY")))
        val first = CatalogItem(id = "maps", name = "maps", source = "dreamshift", auth = key, accounts = true)
        assertFalse(CatalogRules.accountRequired(first))
        assertTrue(CatalogRules.fields(first).none { it.kind == CatalogRules.Field.Kind.ACCOUNT })
        val two = first.copy(connected = listOf("maps"))
        assertTrue(CatalogRules.accountRequired(two))
        val field = CatalogRules.fields(two).first { it.kind == CatalogRules.Field.Kind.ACCOUNT }
        assertTrue(field.required)
        assertEquals(setOf(field.id), CatalogRules.empty(listOf(field), emptyMap()))
        val google = CatalogItem(id = "google", name = "google", source = "dreamshift", auth = CatalogAuth("account"), accounts = true)
        // Google and Microsoft follow the same rule: the first account asks only for its address, the second for a name.
        assertTrue(CatalogRules.fields(google).none { it.kind == CatalogRules.Field.Kind.ACCOUNT })
        assertTrue(CatalogRules.fields(google).any { it.kind == CatalogRules.Field.Kind.EMAIL })
        assertTrue(CatalogRules.fields(google.copy(connected = listOf("google"))).first { it.kind == CatalogRules.Field.Kind.ACCOUNT }.required)
        // Connect's 400 names the accounts a pasted address has already: the form asks for the name.
        val pasted = CatalogItem(id = "https://docs.example.com/mcp", name = "docs", source = "url", auth = CatalogAuth("oauth"))
        val m = dev.taskdesk.mobile.api.ConnectMissing(account = listOf("docs-a"))
        val asked = CatalogRules.fields(pasted, m).first { it.kind == CatalogRules.Field.Kind.ACCOUNT }
        assertTrue(asked.required)
        assertTrue(asked.id in CatalogRules.missingIds(m))
        assertEquals(listOf("docs-a"), kotlinx.serialization.json.Json { ignoreUnknownKeys = true }.decodeFromString(dev.taskdesk.mobile.api.ConnectMissing.serializer(), """{"keys":[],"vars":[],"account":["docs-a"]}""").account)
        assertFalse(CatalogRules.accountRequired(two.copy(accounts = false)))
        assertEquals("big-client", CatalogRules.accountName(" Big Client "))
        assertEquals("acme-gmbh", CatalogRules.accountName("Acme_GmbH!"))
        assertEquals("", CatalogRules.accountName("ü"))
        assertEquals("big-client", dev.taskdesk.mobile.api.ConnectRequest(id = "maps", account = "Big Client").body()["account"])
    }

    @Test fun oneTapOnlyForWhatIsSetUpHereAndAsksForNothing() {
        val built = CatalogItem(id = "linear", source = "dreamshift", auth = CatalogAuth("oauth"))
        assertTrue(CatalogRules.oneClick(built))
        assertTrue(CatalogRules.oneClick(built.copy(source = "team")))
        // GitHub's list, the registry and an address open their sheet first (its No guarantee line).
        assertFalse(CatalogRules.oneClick(built.copy(source = "github")))
        assertFalse(CatalogRules.oneClick(built.copy(source = "registry")))
        assertFalse(CatalogRules.oneClick(built.copy(source = "url")))
        assertFalse(CatalogRules.oneClick(built.copy(auth = CatalogAuth("key", listOf(CatalogKey("K"))))))
        // A first connector keeps the service's name; another account of a connected one needs its own name first.
        assertTrue(CatalogRules.oneClick(built.copy(accounts = true)))
        assertFalse(CatalogRules.oneClick(built.copy(accounts = true, connected = listOf("linear"))))
        assertFalse(CatalogRules.oneClick(built.copy(vars = listOf(CatalogVar("V", required = true)))))
        assertTrue(CatalogRules.oneClick(built.copy(vars = listOf(CatalogVar("V", required = true, default = "eu")))))
        // On a shared server what is not set up here starts at "Asks you".
        assertEquals("approval", CatalogRules.startLevel(built.copy(source = "github"), asksYou = true))
        assertEquals("free", CatalogRules.startLevel(built, asksYou = true))
        assertEquals("free", CatalogRules.startLevel(built.copy(source = "registry"), asksYou = false))
    }

    @Test fun whereItRunsComesFromTheServerOnly() {
        fun one(runs: String) = CatalogRules.parse("""{"entries":[{"id":"x","runs":$runs}]}""").entries.single()
        assertNull(CatalogRules.runs(CatalogItem(id = "x"), server = false))
        assertNull(CatalogRules.runs(one("null"), server = true))
        val remote = one("""{"where":"remote","host":"mcp.example.com"}""")
        assertEquals("On mcp.example.com", CatalogRules.runs(remote, server = false))
        assertEquals("On mcp.example.com", CatalogRules.runs(remote, server = true))
        val local = one("""{"where":"local","package":"npm @example/maps-mcp@1.2.0"}""")
        assertEquals("On this server: npm @example/maps-mcp@1.2.0", CatalogRules.runs(local, server = true))
        assertEquals("On this computer: npm @example/maps-mcp@1.2.0", CatalogRules.runs(local, server = false))
        // The demo sends the same shape.
        val demo = CatalogRules.parse(dev.taskdesk.mobile.Demo.handle("/api/connectors/catalog", "GET", null)).entries
        assertTrue(demo.isNotEmpty() && demo.all { it.runs?.where == "remote" || it.runs?.where == "local" })
    }

    @Test fun aComputerForOnePersonSignsInWithTheKitsCommand() {
        // Single-user Dreamshift answers the catalog and Connect too; a sign-in there is the kit's command.
        val a = dev.taskdesk.mobile.api.json.decodeFromString(ConnectAnswer.serializer(), """{"name":"notes","next":"signin","command":"taskdesk connectors login notes"}""")
        assertEquals(CatalogRules.Next.Command("notes", "taskdesk connectors login notes"), CatalogRules.next(a))
        assertEquals("Notes is added. Sign it in: run this in a terminal on this computer.", CatalogRules.commandNote("Notes", server = false))
        assertEquals("Notes is added. Sign it in: run this in a terminal on this server.", CatalogRules.commandNote("Notes", server = true))
        // "Asks you" is off there: an entry not set up here starts free.
        assertEquals("free", CatalogRules.startLevel(CatalogItem(id = "io.example/notes", source = "registry"), asksYou = false))
    }

    @Test fun theFormComesFromAuthAndVarsOnly() {
        val e = CatalogItem(
            id = "com.example/maps", title = "Maps", accounts = true, connected = listOf("maps"),
            auth = CatalogAuth("key", listOf(CatalogKey("MAPS_KEY", "API key", "Account › Keys", "https://example.com/keys"))),
            vars = listOf(CatalogVar("REGION", "Region", required = true, default = "eu"), CatalogVar("TEAM", null)),
        )
        val f = CatalogRules.fields(e)
        assertEquals(listOf("ACCOUNT:account", "KEY:MAPS_KEY", "VAR:REGION", "VAR:TEAM"), f.map { it.id })
        assertTrue(f[1].secure)
        assertEquals("https://example.com/keys", f[1].url)
        // A key shows its label, else its help, else "API key"; never its name in the key store.
        assertEquals("API key", f[1].label)
        assertEquals("API key", CatalogRules.fields(CatalogItem(id = "k", auth = CatalogAuth("key", listOf(CatalogKey("K", help = "Paste it here"))))).single().label)
        assertEquals("API key", CatalogRules.fields(CatalogItem(id = "k", auth = CatalogAuth("key", listOf(CatalogKey("SECRET_TOKEN"))))).single().label)
        assertEquals("TEAM", f[3].label)
        // A required var with a default counts as filled; the key does not, nor another account's name.
        assertEquals(setOf("ACCOUNT:account", "KEY:MAPS_KEY"), CatalogRules.empty(f, emptyMap()))
        // An OAuth app asks for its client id and secret; a 400 adds what the entry did not name (a pasted address).
        val app = CatalogRules.fields(CatalogItem(id = "a", auth = CatalogAuth("oauth-app")), ConnectMissing(keys = listOf("TOKEN"), vars = listOf("HOST")))
        assertEquals(listOf("KEY:TOKEN", "VAR:HOST", "CLIENT_ID:clientId", "CLIENT_SECRET:clientSecret"), app.map { it.id })
        assertEquals("API key", app[0].label)
        assertEquals(setOf("KEY:TOKEN", "CLIENT_ID:clientId"), CatalogRules.missingIds(ConnectMissing(keys = listOf("TOKEN"), clientId = true)))
        assertEquals("Still needed: API key, Client id", CatalogRules.stillNeeded(app, CatalogRules.missingIds(ConnectMissing(keys = listOf("TOKEN"), clientId = true))))
        assertNull(CatalogRules.stillNeeded(app, emptySet()))
        assertEquals(listOf("EMAIL:email"), CatalogRules.fields(CatalogItem(id = "g", auth = CatalogAuth("account", provider = "google"))).map { it.id })
    }

    @Test fun connectSendsOnlyWhatIsFilledAndFollowsTheAnswer() {
        val b = ConnectRequest(id = "x", account = " ", keys = mapOf("A" to "1", "B" to ""), vars = mapOf("V" to "eu"), level = "approval").body()
        assertEquals(mapOf("id" to "x", "vars" to mapOf("V" to "eu"), "keys" to mapOf("A" to "1"), "level" to "approval", "app" to true), b)
        assertFalse("level" in ConnectRequest(id = "x").body())
        assertEquals(CatalogRules.Next.Done("x"), CatalogRules.next(ConnectAnswer("x", "done")))
        assertEquals(CatalogRules.Next.Open("x", "https://example.com/a"), CatalogRules.next(ConnectAnswer("x", "signin", url = "https://example.com/a")))
        assertEquals(CatalogRules.Next.Device("x", "microsoft"), CatalogRules.next(ConnectAnswer("x", "signin", device = "microsoft")))
        assertTrue(CatalogRules.next(ConnectAnswer("x", "signin")) is CatalogRules.Next.Failed)
        // A 400 that names what is missing marks the form; another error is thrown.
        val m = missingOf(ApiException(400, "x needs A.", """{"error":"x needs A.","plan":{"name":"x"},"missing":{"keys":["A"],"vars":[]}}"""))
        assertNotNull(m)
        assertEquals(listOf("A"), m!!.missing.keys)
        assertNull(missingOf(ApiException(400, "Bad", """{"error":"Bad"}""")))
        assertNull(missingOf(ApiException(502, "x", "{}")))
    }

    @Test fun pastedAddresses() {
        assertEquals("https://mcp.example.com/mcp", CatalogRules.address("  https://mcp.example.com/mcp "))
        assertNull(CatalogRules.address("http://mcp.example.com"))
        assertNull(CatalogRules.address("linear"))
        val e = CatalogRules.entryOf("https://www.mcp.example.com/mcp")
        assertEquals("url", e.source)
        assertEquals("mcp.example.com", e.title)
        assertNull(CatalogRules.sourceNote(e))
        assertEquals("M", CatalogRules.letter(e))
    }

    @Test fun demoAnswersTheCatalogAndConnect() {
        val first = CatalogRules.parse(Demo.handle("/api/connectors/catalog", "GET", null))
        assertEquals("connected first, then the popularity order", "linear", first.entries.first().id)
        assertTrue(first.entries.none { it.source == "registry" })
        assertTrue(first.facets.source.getValue("registry") > 0)
        val searched = CatalogRules.parse(Demo.handle("/api/connectors/catalog?q=relay", "GET", null))
        assertTrue(searched.entries.all { it.source == "registry" } && searched.entries.isNotEmpty())
        val key = first.entries.first { it.auth.kind == "key" && it.connected.isEmpty() }
        val e = runCatching { Demo.handle("/api/connectors/connect", "POST", """{"id":"${key.id}"}""") }.exceptionOrNull() as ApiException
        assertEquals(key.auth.keys.map { it.name }, missingOf(e)!!.missing.keys)
        Demo.handle("/api/connectors/connect", "POST", """{"id":"${key.id}","keys":{"${key.auth.keys.first().name}":"x"}}""")
        assertTrue(CatalogRules.parse(Demo.handle("/api/connectors/catalog", "GET", null)).entries.first { it.id == key.id }.connected.isNotEmpty())
        // An OAuth app's redirect address and Do it for me's brief come from the server (here the demo).
        assertTrue(Demo.handle("/api/logins/redirect?name=maps", "GET", null).contains("\"redirect\":\"https://"))
        assertTrue(Demo.handle("/api/connectors/prompt?id=${key.id}&name=maps", "GET", null).contains("\"prompt\""))
    }
}
