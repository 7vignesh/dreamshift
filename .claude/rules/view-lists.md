---
paths:
  - "web/view.ts"
  - "ios/Dreamshift/API.swift"
  - "web/view.cases.json"
  - "web/view.test.ts"
  - "ios/DreamshiftTests/ViewTests.swift"
  - "server/suggestcards.test.ts"
---

`web/view.ts`: the list a task shows in (Needs input, Working, Workflows, Reminders, Archived) and `needsYou`; one rule for the web, the Mac app and the server's push (`push.ts`). The iPhone has it again in Swift (`TaskItem.view` in `ios/Dreamshift/API.swift`). Both run the cases of `web/view.cases.json` (`web/view.test.ts`, `ios/DreamshiftTests/ViewTests.swift` in the iOS CI): change them together. A schedule never hides an agent at work: Workflows only while the task is idle between runs. `Task.asking` (an open card: Needs input even while the agent works) is kept by the server (`waitsOnCard` in `server/store.ts`): a question or Mac command card counts at once, a suggestion card of Dreamshift (bug report offer, merge, split, move, budget, …) only while the agent does not work, so a working task stays in Working (tests `server/suggestcards.test.ts`, `server/asking.test.ts`).

The web's Scheduled page and its sidebar section (wide screen) list every chat with a schedule, Bots aside, from whichever list it is in, also from Later: a reminder does not stop its runs (`scheduledTasks` in `web/view.ts`, test in `web/view.test.ts`).

See also (notes that name the same files; read them before you change shared rules): `android-app`, `bots`.
