package dev.taskdesk.mobile

import dev.taskdesk.mobile.api.CatalogEntry
import dev.taskdesk.mobile.api.ProviderStub
import dev.taskdesk.mobile.api.ProviderUsage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ProviderWizardRulesTest {
    private val entries = listOf(
        CatalogEntry(kind = "claude", label = "Claude", hint = "Your Claude account.", multi = false, account = true),
        CatalogEntry(kind = "codex", label = "OpenAI Codex", hint = "Your ChatGPT subscription.", multi = false, account = true),
        CatalogEntry(kind = "ollama", label = "Ollama", hint = "Local models.", multi = true),
        CatalogEntry(kind = "anthropic", label = "Anthropic-compatible", hint = "Custom endpoint.", multi = true),
        CatalogEntry(kind = "acp", agent = "kiro", label = "Kiro", hint = "ACP agent.", installed = false, multi = false),
    )

    @Test fun visibleEntriesAndMoreCount() {
        assertEquals(1, ProviderWizard.moreCount(entries))
        assertFalse(ProviderWizard.visibleEntries(entries, more = false, query = "").any { it.kind == "acp" })
        assertEquals(entries.size, ProviderWizard.visibleEntries(entries, more = true, query = "").size)
        assertEquals(listOf("acp:kiro"), ProviderWizard.visibleEntries(entries, more = false, query = "kiro").map { it.entryId })
    }

    @Test fun stepsReuseAndValidation() {
        assertEquals(listOf(ProviderWizard.Step.PROVIDER, ProviderWizard.Step.SIGNIN), ProviderWizard.stepsOf(entries[0]))
        assertEquals(listOf(ProviderWizard.Step.PROVIDER, ProviderWizard.Step.IDENTITY, ProviderWizard.Step.SIGNIN), ProviderWizard.stepsOf(entries[1]))
        assertEquals(listOf(ProviderWizard.Step.PROVIDER, ProviderWizard.Step.CONFIG, ProviderWizard.Step.SIGNIN), ProviderWizard.stepsOf(entries[2]))

        val existing = listOf(ProviderStub(id = "codex", kind = "codex", name = "Codex"))
        assertTrue(ProviderWizard.reuses(entries[1], existing))

        assertTrue(ProviderWizard.configProblems("ollama", mapOf("baseUrl" to "http://127.0.0.1:11434")).isEmpty())
        assertTrue(ProviderWizard.configProblems("ollama", mapOf("baseUrl" to "https://example.com")).isNotEmpty())
        assertTrue(ProviderWizard.configProblems("anthropic", mapOf("baseUrl" to "https://api.example.com", "auth" to "none")).isEmpty())
    }

    @Test fun providerMenuAndPreferOrder() {
        val g1 = ProviderUsage.AccountGrant(id = "g1", source = "alice", owner = "alice", sharedWith = listOf("*"), email = "alice@example.com")
        val g2 = ProviderUsage.AccountGrant(id = "g2", source = "bob", owner = "bob", sharedWith = listOf("*"), email = "bob@example.com")
        val p = ProviderUsage(
            id = "codex",
            kind = "codex",
            name = "Codex",
            email = "alice@example.com",
            ready = true,
            status = "Ready",
            signIn = "ChatGPT",
            accountGrants = listOf(g1, g2),
            accountOrder = listOf("g1", "g2"),
        )
        val admin = AccountMenu.Viewer(multiplayer = true, me = "alice", admin = true)
        val items = ProviderMenu.items(p, listOf("codex", "codex-2"), admin) { it }
        assertTrue(ProviderMenu.Item.Sharing in items)
        assertTrue(ProviderMenu.Item.MoveUp(disabled = true) in items)
        assertTrue(ProviderMenu.Item.MoveDown(disabled = false) in items)
        assertTrue(ProviderMenu.Item.PreferGrant("g2", "bob@example.com") in items)
        assertTrue(ProviderMenu.Item.Edit in items)
        assertTrue(ProviderMenu.Item.Remove in items)
        assertEquals(listOf("g2", "g1"), ProviderMenu.preferOrder(p, "g2", "alice"))

        val member = AccountMenu.Viewer(multiplayer = true, me = "bob", admin = false)
        val mItems = ProviderMenu.items(p, listOf("codex"), member) { it }
        assertFalse(ProviderMenu.Item.Sharing in mItems)
        assertFalse(ProviderMenu.Item.Edit in mItems)
        assertFalse(ProviderMenu.Item.Remove in mItems)
    }
}
