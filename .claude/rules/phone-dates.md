---
paths:
  - "android/app/src/main/java/dev/taskdesk/mobile/DateText.kt"
  - "android/app/src/main/java/dev/taskdesk/mobile/RemindTimes.kt"
  - "android/app/src/main/java/dev/taskdesk/mobile/TodoRules.kt"
  - "ios/Dreamshift/DateText.swift"
  - "ios/Dreamshift/Todos.swift"
---

# Dates on the phones: one helper per app

Every day or date the iPhone and Android apps write goes through `DateText` (ios/Dreamshift/DateText.swift,
android/…/DateText.kt), in the app's language (`L10n.shared.locale` / `I18n.localeOf`), never a format string of its own:

- `day(d, year)`: "24 Dec", German "24. Dez.", French "24 déc.", Spanish "24 dic"; with the year when asked (pass
  `year != now's year` for "the year only when it is another").
- `weekday(d)`: the short weekday ("Tue", "Di.").
- `stamp(at, now)`: "09:30" today, "Tue 09:30" within six days before or after, else "24 Dec 09:30" (with the year in
  another year). For times that can be weeks away: a Bot's next and last run, an old list, a call log.
- iPhone `time(d)`: "09:30" on the 24-hour clock.

Built on them: the to-do label (`TodoRules.label`), the reminder text (Android `RemindTimes.text`, iPhone
`RemindTime.text`), the activity time, the Usage day read-out, an account's sign-in end. English uses en-GB, as the rest
of the app does (so September is "Sept"). Tests: DateTextTest.kt, DateTextTests.swift (each language).
