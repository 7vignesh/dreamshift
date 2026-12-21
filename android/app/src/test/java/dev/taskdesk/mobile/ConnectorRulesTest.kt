package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.AccountUsage
import dev.taskdesk.mobile.api.FolderRule
import dev.taskdesk.mobile.api.FolderServer
import dev.taskdesk.mobile.api.LoginBroken
import dev.taskdesk.mobile.api.LoginConnector
import dev.taskdesk.mobile.api.LoginSecret
import dev.taskdesk.mobile.api.LoginsPage
import dev.taskdesk.mobile.api.PersonItem
import dev.taskdesk.mobile.api.TaskItem
import dev.taskdesk.mobile.api.json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** The rules of the iPhone's LoginsView and AccountSwitchView, and the owner names of Store.swift. */
class ConnectorRulesTest {
    private val ago = { _: String -> "1 hour ago" }
    private val key = LoginSecret("taskdesk", "STRIPE_API_KEY", "2026-12-01T00:00:00Z", LoginSecret.Check(false, "2026-12-08T00:00:00Z", "401"))
    private val stripe = LoginConnector(name = "stripe", state = "ok", group = "key", keys = listOf("taskdesk/STRIPE_API_KEY"))
    private val github = LoginConnector(name = "github", state = "ok", canLogin = true, group = "login", refreshedAt = "2026-12-08T00:00:00Z")
    private val page = LoginsPage(true, listOf(stripe, github), listOf(key, LoginSecret("taskdesk", "OTHER")), listOf(LoginBroken("secret", "secret:taskdesk/STRIPE_API_KEY", "STRIPE_API_KEY", "expired")))

    @Before fun reset() = Demo.reset()

    @Test fun oneKeyConnectorReplacesItsKey() {
        val a = ConnectorRules.rowActions(stripe, page)
        assertEquals("Replace key", a.primary?.label)
        assertTrue(a.menu.isEmpty())
        assertTrue(ConnectorRules.isBad(stripe, page))
        assertEquals("STRIPE_API_KEY · failed 1 hour ago", ConnectorRules.sub(stripe, page, ago))
    }

    @Test fun loginConnectorSignsInAgain() {
        val a = ConnectorRules.rowActions(github, page)
        assertTrue(a.primary is ConnectorRules.Action.SignIn)
        assertEquals("Renews itself · renewed 1 hour ago", ConnectorRules.sub(github, page, ago))
        assertEquals("Sign-in broken: token revoked", ConnectorRules.sub(github.copy(state = "error", error = "github: token revoked"), page, ago))
        assertEquals(ConnectorRules.RowActions(null, emptyList()), ConnectorRules.rowActions(LoginConnector(name = "x", state = "ok", group = "server"), page))
    }

    @Test fun microsoftAccountSignsInAgainWithACode() {
        // A phone-held Microsoft account (server/logins.ts `codeLogin`): the server gets a code, no sign-in page.
        val ms = LoginConnector(name = "microsoft-work", state = "needs-login", group = "protected", email = "a@work.example", codeLogin = true)
        val p = page.copy(connectors = listOf(ms), broken = listOf(LoginBroken("connector", "connector:microsoft-work", "microsoft-work", "Sign in again on the server")))
        val fix = ConnectorRules.fix(p.broken[0], p)
        assertTrue(fix is ConnectorRules.Action.CodeSignIn)
        assertEquals("Sign in again on the server", fix!!.label)
        assertTrue(ConnectorRules.rowActions(ms, p).primary is ConnectorRules.Action.CodeSignIn)
        assertTrue(ConnectorRules.rowActions(ms, p).menu.isEmpty())
        // The server's answer for the poll (GET /api/logins/device/<id>).
        val s = json.decodeFromString(dev.taskdesk.mobile.api.CodeSignIn.serializer(), """{"code":"FQK8L2XMP","url":"https://microsoft.com/devicelogin","done":false,"ok":false}""")
        assertEquals("FQK8L2XMP", s.code)
        assertFalse(s.done)
    }

    @Test fun checkAndLevelInEveryMenu() {
        val c = github.copy(level = "approval", levels = listOf("free", "approval", "never"))
        val more = ConnectorRules.moreActions(c)
        assertTrue(more[0] is ConnectorRules.Action.Check)
        assertEquals("Level: Asks you", more[1].label)
        // A phone-held account has no check; one level only: no level choice.
        val phone = LoginConnector(name = "google-home", state = "needs-login", group = "protected", level = "approval", levels = listOf("approval"))
        assertTrue(ConnectorRules.moreActions(phone).isEmpty())
        assertEquals("free", LoginConnector(name = "x", group = "key").levelNow)
        assertEquals("approval", LoginConnector(name = "x", group = "protected").levelNow)
    }

    @Test fun looseningAsksForTheFingerprintFirst() {
        assertTrue(ConnectorRules.loosens("never", "approval"))
        assertTrue(ConnectorRules.loosens("never", "free"))
        assertTrue(ConnectorRules.loosens("approval", "free"))
        assertFalse(ConnectorRules.loosens("free", "approval"))
        assertFalse(ConnectorRules.loosens("approval", "never"))
        assertFalse(ConnectorRules.loosens("free", "free"))
        assertEquals("github: Asks you. Chats get it from their next turn.", ConnectorRules.levelNote("github", "approval", false))
        assertEquals("github is turned off for agents. Chats get it again once you set another level.", ConnectorRules.levelNote("github", "never", false))
        assertEquals("github: the service accepted the sign-in.", ConnectorRules.checkNote(github, emptyList()))
        assertEquals("stripe: STRIPE_API_KEY works.", ConnectorRules.checkNote(stripe, listOf("STRIPE_API_KEY works")))
    }

    @Test fun renameGivesEveryConnectorAnAccountName() {
        // The same rule as the web's (web/Logins.tsx): Rename only where the server says so, before Remove.
        val linear = LoginConnector(name = "linear", group = "key", canRename = true)
        val more = ConnectorRules.moreActions(linear)
        assertTrue(more[more.size - 2] is ConnectorRules.Action.Rename)
        assertEquals("Rename…", more[more.size - 2].label)
        assertTrue(ConnectorRules.moreActions(LoginConnector(name = "github", group = "login")).none { it is ConnectorRules.Action.Rename })
        assertEquals("linear-work", ConnectorRules.renamed(linear, " Work "))
        val work = LoginConnector(name = "linear-work", group = "key", account = "work", canRename = true)
        assertEquals("linear", ConnectorRules.serviceOf(work))
        assertEquals("linear", ConnectorRules.renamed(work, ""))
        assertEquals("linear-big-client", ConnectorRules.renamed(work, "Big Client"))
        val row = json.decodeFromString(LoginConnector.serializer(), """{"name":"linear-work","account":"work","canRename":true}""")
        assertEquals("work", row.account)
        assertTrue(row.canRename)
    }

    @Test fun removeIsInTheMenuOfEveryServerConnector() {
        val more = ConnectorRules.moreActions(stripe)
        assertTrue(more.last() is ConnectorRules.Action.Remove)
        assertEquals("Remove", more.last().label)
        // A phone-held account is removed in its own section (it lives on the phone).
        assertTrue(ConnectorRules.moreActions(LoginConnector(name = "google-home", group = "protected")).none { it is ConnectorRules.Action.Remove })
    }

    @Test fun githubSignsInWithItsOwnCode() {
        // GitHub's row (web/Logins.tsx `isGithub`): GitHub's own sign-in, never the connector's browser login.
        val gh = LoginConnector(name = "github", kind = "login", state = "expired", canLogin = true, group = "login")
        assertTrue(ConnectorRules.rowActions(gh, page.copy(connectors = listOf(gh))).primary is ConnectorRules.Action.GithubSignIn)
        assertEquals("Sign in to GitHub", ConnectorRules.Action.GithubSignIn.label)
        val p = page.copy(connectors = listOf(gh), broken = listOf(LoginBroken("connector", "connector:github", "github", "expired")))
        assertTrue(ConnectorRules.fix(p.broken[0], p) is ConnectorRules.Action.GithubSignIn)
        // Another login connector keeps its browser sign-in.
        assertTrue(ConnectorRules.rowActions(gh.copy(name = "notion"), page).primary is ConnectorRules.Action.SignIn)
    }

    @Test fun connectorsPerFolder() {
        val servers = listOf(FolderServer("github", local = false), FolderServer("files", local = true), FolderServer("db", local = true))
        assertEquals("all 3 · 2 local", FolderRules.summary(null, servers))
        assertEquals("2 on · 1 local", FolderRules.summary(listOf("github", "files"), servers))
        assertEquals(listOf("github"), FolderRules.toggle(listOf("github", "files"), "files"))
        assertEquals(listOf("github", "db"), FolderRules.toggle(listOf("github"), "db"))
        assertEquals(listOf("old"), FolderRules.gone(listOf("github", "old"), servers))
        assertEquals(listOf(FolderRule("~/Code/app", listOf("github"))), FolderRules.cleaned(listOf(FolderRule(" ~/Code/app ", listOf("github")), FolderRule("  ", listOf("db")))))
    }

    @Test fun missingKeyIsAdded() {
        val c = stripe.copy(keys = listOf("taskdesk/NEW_KEY"))
        val p = page.copy(connectors = listOf(c), broken = listOf(LoginBroken("connector", "connector:stripe", "stripe", "key missing")))
        val fix = ConnectorRules.fix(p.broken[0], p) as ConnectorRules.Action.Key
        assertEquals("Add key", fix.label)
        assertTrue(fix.add)
        assertEquals("NEW_KEY", fix.secret.name)
        assertEquals("NEW_KEY: missing", ConnectorRules.sub(c, p.copy(broken = emptyList()), ago))
    }

    @Test fun otherKeysAreTheOnesNoConnectorShows() {
        assertEquals(listOf("taskdesk/OTHER"), ConnectorRules.otherKeys(page).map { it.id })
        assertEquals("Replace", ConnectorRules.fix(page.broken[0], page)?.label)
    }

    @Test fun accountSwitcherListsUsableAccountsInOrder() {
        val a = AccountUsage(id = "a", email = "a@example.com", active = true, rank = 1)
        val b = AccountUsage(id = "b", email = "b@example.com", rank = 0)
        val c = AccountUsage(id = "c", email = "c@example.com", mayUse = false)
        val d = AccountUsage(id = "d", email = "d@example.com", state = "rejected", rank = 2)
        assertEquals(listOf("b", "a", "d"), AccountRules.shown(listOf(a, b, c, d)).map { it.id })
        assertFalse(AccountRules.canUse(a)); assertTrue(AccountRules.canUse(b)); assertFalse(AccountRules.canUse(d))
        assertTrue(AccountRules.canRelogin(d)); assertFalse(AccountRules.canRelogin(b))
        assertEquals("limited", AccountUsage(email = "x", limitedUntil = 2e15).effectiveState(1e12))
        assertEquals("Sign in again", AccountRules.limitRow(true).second)
    }

    @Test fun ownerOfATeammatesTask() {
        val t = TaskItem(id = "t", owner = "bob")
        val people = mapOf("bob" to PersonItem("bob", "Bob Builder"))
        val v = Viewer("alice", multiplayer = true)
        assertEquals("Bob Builder", PeopleRules.teammate(t, v, people)?.name)
        assertEquals("Carol", PeopleRules.teammate(t.copy(owner = "carol"), v, people)?.name)
        assertNull(PeopleRules.teammate(t.copy(owner = "alice"), v, people))
        assertNull(PeopleRules.teammate(t, Viewer.SINGLE, people))
    }

    @Test fun rowBadgeShowsEveryOwnerUnderEveryone() {
        val t = TaskItem(id = "t", owner = "alice")
        val people = mapOf("alice" to PersonItem("alice", "Alice", avatar = "/avatar/alice?v=1-abcd1234"))
        val v = Viewer("alice", multiplayer = true)
        assertEquals("/avatar/alice?v=1-abcd1234", PeopleRules.rowOwner(t, v, people, everyone = true)?.avatar)
        assertNull("my own task under Mine: no badge", PeopleRules.rowOwner(t, v, people, everyone = false))
        assertEquals("Bob", PeopleRules.rowOwner(t.copy(owner = "bob"), v, people, everyone = false)?.name)
        assertNull(PeopleRules.rowOwner(t, Viewer.SINGLE, people, everyone = true))
    }

    @Test fun demoAnswersTheNewCalls() {
        val p = json.decodeFromString(LoginsPage.serializer(), Demo.handle("/api/logins", "GET", null))
        assertEquals(1, p.broken.size)
        Demo.handle("/api/logins/secret", "POST", """{"service":"taskdesk","name":"STRIPE_API_KEY","value":"x"}""")
        assertTrue(json.decodeFromString(LoginsPage.serializer(), Demo.handle("/api/logins", "GET", null)).broken.isEmpty())
    }
}
