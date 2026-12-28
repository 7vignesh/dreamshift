---
paths:
  - "web/Chat.tsx"
  - "web/App.tsx"
  - "web/Stack.tsx"
  - "web/md.tsx"
  - "web/streamsplit.ts"
  - "web/TaskRow.tsx"
  - "web/taskstore.ts"
  - "web/stable.ts"
  - "web/SideChrome.tsx"
  - "web/RightPanel.tsx"
  - "scripts/render-count.mjs"
---

Smooth typing, scrolling and streaming in the desktop app's (web) chat. The phone apps' rules are in `mobile-smooth`.

- The chat's rows are one `useMemo` (`rowsEl` in `Chat.tsx`) over everything they read; typing (the draft is Chat state), the Working line's clock and streamed text do not draw them again (a keystroke in a chat of 200 messages went from about 20 ms to 1 ms). The rows call their actions through `stable` (`RowActions`), which calls the newest version (`latest`), so a row drawn earlier never runs an old one. A new value a row shows goes into `rowsEl`'s dependencies; a new action goes into `RowActions`, `latest` and `stable`.
- The Working line's clock ticks in its own component (`Ticking`), not in Chat's state.
- Streamed text (`delta`) is kept in a ref in `App.tsx` (`streams`) and draws only for the open task, at most once a frame (`showStream`): before, every delta of every working task re-rendered the whole app.
- The agent's text while it writes is drawn by `StreamMd` (`md.tsx`), not `Md`: only the paragraph being written is parsed on each frame; the finished ones before it (up to the last blank line outside a code fence, `splitStreamed` in `streamsplit.ts`, tested) are parsed once when a paragraph ends. Parsing the whole answer (marked, DOMPurify, the copy buttons) on every frame made a long answer slower with each word. The finished message is drawn by `Md` as before.
- The open decision stack card (`StackDock` in `Stack.tsx`) is memoized on `task.id`, the stack event (events keep their object while unchanged, `eventstore.ts`) and a stable close action (a ref to the newest one): the chat draws on every live event and task update while an agent works, and each drew the whole card under the person's scroll. A new value the card reads from its props goes into the memo's compare. Its grace countdown ticks in `GraceCountdown`, not in the card.

## Task list and sidebar rows

A live update of one chat (busy, title, unread, the now-step) draws that chat's sidebar row and nothing of the open chat. Before, the task list was a `useState` at the top of `App.tsx`: every `task` message, the full load every minute and every archive page made new objects for all tasks and drew every row, the open chat and its cards again (a rename of another chat: 30 rows and 63 components of the open chat).

- The service's task list lives in `web/taskstore.ts` (`useTaskList`, `setTasks`, like `eventstore.ts` for the chats). Every change goes through `shareTasks`: a task equal to the copy the list has keeps that object, and a list with nothing new is the old list, so listeners do not hear about it. `App.tsx` `tasks` (side chats rolled up, the fixed Bots named) is shared the same way (`useSharedList`). Never change a task object in place: make a new one, the store compares new objects only.
- The store tells React at once (`useSyncExternalStore` updates draw synchronously, also from an effect): an effect that writes the task list or calls the service whenever a task changes must reach a state where it stops, or React ends the app with error #185 (Maximum update depth). The mark-read effects of the open task and the side chat send each news once (`markedRef`, `sideMarkedRef` in `App.tsx`): when the answer does not take, they do not ask again (the demo once wrote `seen` under another person). `scripts/first-page.mjs` (in the chat e2e, `first-page`) loads a fresh install's first page in the built UI and fails on a render error or a mark-read loop.
- A sidebar row is `TaskRow` (`web/TaskRow.tsx`), a `memo` component. Its props are the task and plain values for this row (`current`, `jumpN`, `botDrop`, `armed` …); a value only some rows need goes only to them (`anyTimerRow` only to Bot rows). What a row does goes through one `RowActions` object, `rowOn` in `App.tsx`, made with `useStableHandlers` (`web/stable.ts`): its functions never change and call the newest closure. A new row action goes into `RowActions` and `rowOn`; a new value the row shows becomes a prop, never a read of App state.
- `Chat` is a `memo` component too. `App.tsx` gives it its handlers through `useStableHandlers` (`chatOn`, `sideChatOn`; a handler that is only sometimes there stays `undefined` then, the object changes with it), its top strip as a `useMemo` node (`chatTop`) and its parent as a memoized object. A new Chat prop: a handler goes into `chatOn`/`sideChatOn`, a value must keep its identity while it does not change.
- What a memo component reads from module state while it renders must make it draw when it changes: `useMe()` (`team.ts`: who I am, the people), `useServerMode()` (`mode.ts`), `useT()` (language). Chat's relative times keep their own clock (`useMinute`); the rows get App's `now`.
- A list position is still a row's own value: when a chat moves (Needs you → Working), the rows whose ⌘1–⌘9 number changed draw again too.
- `scripts/render-count.mjs` proves it in the real built UI (headless Chrome, a tiny React DevTools hook that counts the components React ran per commit, sorted by `.srow`, `.chat-body`, `.chat-col`): chat B open, chat A renamed and then a whole turn in A. `--assert` fails when a rename draws more than one row or anything of chat B, or a turn draws anything of chat B; the chat e2e runs it (`render-count` scenario). It measures away from the app's 30 s and the minute clock, which draw anyway.

## App chrome

`App` still listens to the whole task list: its keys (J/K, ⌘1–⌘9), Needs you, the counts and many handlers read it. So a live update of another chat runs `App` again, but the chrome under it keeps still: a rename of another chat draws about 25 components (App, that chat's row, what shows a count that changed), not about 380 (the sidebar's head, the Chats/Bots switch, the sort menu, the account row, the setup box, the side panel's tab strip and the window's buttons each time).

- The chrome is memo components with plain values and handlers from one stable object, `chromeOn` in `App.tsx` (`useStableHandlers`): `web/SideChrome.tsx` (`SideBrand`, `SideNewChat`, `SideViews`, `DrawerHead`, `FrameNav`) and `SideSort`, `AccountRow`, `AppsBox`, `YourTodos`, `SearchField`, `StarPrompt`, `KeyHint`, `ClipToast`, `Dividers`, `RecordingPill`, `ConfirmDialog`, `NewBotFolderPopover`, all `memo`. A new chrome handler goes into `chromeOn`; a value must keep its identity while it does not change (`botSortSide` and `appRows` are memoized, `appRows` by value; the sidebar's to-dos row gets only the chats with to-dos, shared with `useSharedList`).
- `SideViews`' Needs you count reaches its badge through a context, so a new number draws the badge and not the Radix tabs around it.
- `RightPanel`'s tab strip is `PanelStrip`, a memo with its own compare: tabs and launcher items count as the same while their id, name, keys and the kind of icon (and `extra`) are the same; every handler goes through one `useStableHandlers` object, the launcher's items run by id (`act.run`), so a skipped draw never keeps an old closure.
- A clock in a component runs only while it shows something that moves (`useSeconds` in `Voice.tsx` ticks only while a recording runs; it ticked four times a second for ever and drew `RecordingPill` each time).
- `render-count.mjs --owner` lists where the drawn components sit under `App` (build with `npx vite build --minify false` first, so the names stay); `--assert` also fails when a rename draws more than 80 components.
