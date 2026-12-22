package dev.taskdesk.mobile

import dev.taskdesk.mobile.vault.Slug
import dev.taskdesk.mobile.vault.SmsCode
import org.junit.Assert.assertEquals
import org.junit.Test

/** The code inside an SMS: the iPhone's cases (ios/DreamshiftTests/SMSCodeTests.swift). Change them together. */
class SmsCodeTest {
    @Test
    fun codes() {
        val cases = listOf(
            "Ihre smsTAN für die Anmeldung bei der TK lautet: 482913" to "482913",
            "Your verification code is 123 456. Do not share it." to "123456",
            "TAN: 7731-0042 für Überweisung von 120,50 EUR an Max" to "77310042",
            "Am 01.12.2026 um 18:30: Ihr Bestätigungscode 5512" to "5512",
            "G-839201 is your Google verification code." to "839201",
            "Kontostand: 1250,00 EUR. Ihre smsTAN lautet 482913" to "482913",
            "Shipping order #123456: your verification code is 998877" to "998877",
            "Ruf uns an unter +49 30 0000 0000" to null, // private-scan: allow fake number
            "Betrag 1250,00 EUR wurde gebucht" to null,
            "Hallo, wie geht's?" to null,
        )
        for ((text, want) in cases) assertEquals(text, want, SmsCode.extract(text))
    }

    /** server/onepass.ts slugOf: the sealed box's AAD names it, so it must match the server's exactly. */
    @Test
    fun vaultSlugs() {
        assertEquals("privat-geschutzt", Slug.of("Privat (geschützt)"))
        assertEquals("linedesk", Slug.of("  Linedesk  "))
        assertEquals("vault", Slug.of("!!!"))
        assertEquals("a".repeat(40), Slug.of("a".repeat(50)))
    }
}
