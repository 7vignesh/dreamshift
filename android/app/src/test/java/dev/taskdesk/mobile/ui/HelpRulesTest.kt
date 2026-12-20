package dev.taskdesk.mobile.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class HelpRulesTest {
    @Test fun leadIsTheFirstSentence() {
        assertEquals("Put only logins there.", HelpRules.lead("Put only logins there. Passwords are checked."))
        assertEquals("One sentence only", HelpRules.lead("One sentence only"))
    }

    @Test fun anAbbreviationDoesNotEndTheSentence() {
        assertEquals(
            "Eine KeePass-Datenbank (.kdbx) auf diesem Server, z. B. eine, die du mit KeePassXC abgleichst.",
            HelpRules.lead("Eine KeePass-Datenbank (.kdbx) auf diesem Server, z. B. eine, die du mit KeePassXC abgleichst. Nur Einträge der Gruppe werden gelesen."),
        )
        assertEquals("A database, e.g. one in sync.", HelpRules.lead("A database, e.g. one in sync. Only that group is read."))
        assertEquals("Turn it on.", HelpRules.lead("Turn it on. Then wait."))
    }
}
