---
paths:
  - "server/activity.ts"
  - "server/activity.test.ts"
  - "shared/items/activityitem.ts"
  - "shared/items/infosummary.ts"
  - "ios/Dreamshift/ActivityRow.swift"
  - "android/app/src/main/java/dev/taskdesk/mobile/Activities.kt"
  - "android/app/src/main/java/dev/taskdesk/mobile/ui/ActivityRow.kt"
  - "web/linkcard.ts"
  - "web/linkcard.test.ts"
  - "web/linkcard.cases.json"
  - "ios/Dreamshift/LinkCard.swift"
  - "ios/DreamshiftTests/LinkCardTests.swift"
  - "android/app/src/main/java/dev/taskdesk/mobile/LinkCard.kt"
  - "android/app/src/main/java/dev/taskdesk/mobile/ui/LinkCardRow.kt"
  - "android/app/src/test/java/dev/taskdesk/mobile/LinkCardTest.kt"
---

`server/activity.ts`: activity rows, one quiet pill in the chat (`ChatEvent` kind `activity`: `act`, `text`, optional `ref` link to another task, `who`) for what changes a task without a message: split and Keep together (in both tasks), merge and Keep separate, a card the agent closed, account/model/place switches, schedule, reminder, archive, rename, and another task's agent acting on it (`byOf`: the tool calls carry `via`, the task whose agent asked, also in single-user mode). Web `ActivityRow` in `web/Chat.tsx`, iPhone `ActivityRow` in `ios/Dreamshift/ActivityRow.swift`, Android `ActivityRow` in `ui/ActivityRow.kt` (text by `Activities.kt`); tests `server/activity.test.ts`.

The row's item (`shared/items/activityitem.ts`, pure, the chat's one item model like `shared/items/noteitem.ts`): `activityItem(ev)` matches the English `text` against the server texts (`web/i18n/de/server.ts` through `serverPart` in `web/i18n/server.ts`) and gives `labelKey` + `labelVars` (+ `labelSubs` for parts that are server texts themselves, such as a switch's reason), the same for `who` as `whoKey` + `whoVars`, and an `icon` name by the `act` (`ACT_ICONS`; an unknown act: `clock`). A text the table does not know keeps its words. The server sets it in `addEvent`, `patchEvent` (when text or who change) and on read (`normalizeEvent`, `withCurrentActivity`); the apps only translate and draw, with a fallback by the old fields for an older server. The whole server table has German on the phones (`i18n-de-server.json`, `de-server.json`; equal to the web's, checked by `shared/items/activityitem.test.ts`): a new server text needs no phone change. All three run `shared/items/activityitem.cases.json`.

A title cut at its limit (rename, `set_title`, a reminder's or scheduled run's title, a WhatsApp task, an Inbox conversation's session, a brought-in session, a webhook's task, a report taken to GitHub) and these texts cut for the task list (an archived task's prompt and brief, an older task's prompt in the phone's list, a webhook's payload, the summary, a plan step on the Now line) use `clip` of `web/imagerefs.ts`: never half an emoji, which Node writes as a lone `\ud83d` that the iPhone's JSON decoder refuses for the whole answer. Tests in `server/activity.test.ts` and `server/tasklist.test.ts`. A blank title (`set_title`, or Rename with only spaces) is refused and the chat keeps its name: a blank one would count as the chat's name, and no later name could replace the automatic one (`mayRetitle`, `firsttitle.ts`).

Pages and visuals (`act` `page`: a page the agent opened, `url`, `label`, `where`; `widget`: a visual it made, `title`, `html`, `url` its page in the local browser (`/local-browser/…`, legacy `/preview/…`), `widgetpreview.ts`) are cards, not pills. Web `PageCard` in `Chat.tsx` and `WidgetCard` in `Widget.tsx` (the visual drawn in the chat). The phone apps draw a card from `web/linkcard.ts` `linkCardOf` (icon, title, "{host}, opened in the browser/preview" or "Visual made by the agent", the time, and Open: a page opens like any link in the chat, the in-app browser or the preview; a visual opens its page in the local browser; a page without a web address stays a pill): iOS `LinkCard.swift` (`LinkCardRow`), Android `LinkCard.kt` + `ui/LinkCardRow.kt`; all three run `web/linkcard.cases.json`. The phones get a visual without its HTML (`slimEvents`).

The wire item carries an optional `summaryKey` from `shared/items/infosummary.ts`. Model selection, upgrades and other detailed activity rows show a short translated label. The chevron reveals the original description, links, actor and time. File overlap and link cards use their own rows.
