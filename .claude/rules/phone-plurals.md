---
paths:
  - "android/app/src/main/java/dev/taskdesk/mobile/I18n.kt"
  - "ios/Dreamshift/I18n.swift"
  - "scripts/i18n-phone-scan.mjs"
---

# Counts on the phones: one plural helper per app

A count in words on the iPhone or Android goes through `plural(one, other, n, vars)` (I18n.swift, I18n.kt), never a
hand-written `n == 1 ? tr("1 …") : tr("{n} …")` branch:

- `plural("1 login", "{n} logins", n)`: `one` for exactly 1, `other` for everything else (0 too); both are tr() keys
  and get {n} filled, more marks as the last argument (`"vault" to v.name`, `["vault": v.name]`).
- Both keys need German, Spanish and French like any tr() key; `scripts/i18n-phone-scan.mjs` reads both literals of a
  `plural(` call (keysUsed), so `web/i18n-phone.test.ts` reports a missing one.
- Not for choices that only look like counts: "Start 1 step" vs "Start: {step}", one computer's name vs a list, the
  local browser's title. Those stay an `if`.
- Not inside rules that take their translator as a parameter (StepSub.meta, TurnFold.filesChangedLabel: `tr: ToolTr`,
  shared with the web's feed items and tested with a German one): plural() would call the app's global tr instead.
- The rule is English's (1 vs not 1). French reads 0 as singular; no text so far shows 0 where that matters.
