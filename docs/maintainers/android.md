# The Android app: for maintainers

The plan the app was built by, the decisions, the security review and the release. Building, pairing and push for
everyone: [../android.md](../android.md).

## iPhone app vs. Android: what maps to what

| iPhone (`ios/Dreamshift`) | Android | Notes |
| --- | --- | --- |
| `API.swift` (models, `Pairing`, client) | `api/` (kotlinx.serialization models, OkHttp client) | Same JSON, unknown fields ignored. |
| Keychain token (`Pairing.writeToken`) | Android Keystore AES key + an encrypted file | Token never in plain preferences or backups. |
| `taskdesk://join?control&target&key&token` (QR from ⇧I) | Same link: the pairing screen scans it (CameraX + ZXing, `ui/QrScanner.kt`), intent filter on `taskdesk://join`, or a pasted link | Scanned in the app first; the camera app can open it too. An old Tailscale `taskdesk://pair?…` link shows `Pairing.OLD_CODE`. |
| `Store.swift` (poll every 4 s, optimistic) | `Store` (ViewModel + StateFlow, poll every 4 s while in front) | Same rules; the optimistic changes live in `Store.kt` (no file of their own), sends in order (`Store.inOrder`, like web/sendorder.ts). |
| `TaskListView.swift` (TabView Chats · Bots · To-dos · Settings, tiles Later · Scheduled · Archived) | `NavigationBar` Chats · Bots · To-dos · Settings, the same three tiles under the chats | Material 3. A wide window (600 dp and up: a tablet, an opened foldable, a phone turned) gets the split view: a `NavigationRail`, the list (320–400 dp) and the chat or New chat beside it, the open row shaded, "No chat open" when none is; the chat's top-left button (Ctrl+Shift+S) is "Chat full width" / "Show the list" (Settings › Chats "Chat full width by default", this device). The chat keeps a readable width (820 dp). `Wide.kt` (rules, tested in `WideTest`) and `ui/WideFrame.kt`. |
| `TaskDetailView.swift` (chat), `Markdown.swift` | `ChatScreen`, a small Markdown renderer | Same events as `slimEvents`. |
| iPad keyboard shortcuts (`keyboardShortcut`, ⌘ and ⌃⌘) | `Shortcuts` in `Wide.kt`, handled in `MainActivity.dispatchKeyEvent`: Ctrl+1…4 tabs, Ctrl+N new task, Ctrl+R refresh (in a chat also the reply box), Ctrl+[ back, Ctrl+Shift+S list, Ctrl+Shift+A archive; Ctrl+Enter sends in the reply box | Listed in Android's shortcut helper (Meta+/). |
| `Dock.swift` (question card, done card, "?", remind chips, commands) | `Dock.kt` | docs/cards.md is the spec for both. |
| `Todos.swift` | `TodosScreen` | `/api/todos`. |
| `VoiceNote.swift`, `VoiceOutbox.swift`, `Dictation.swift` | `AudioRecord` 16 kHz mono WAV (`Voice.kt`) → `/api/voice`; a voice reply or voice task goes through `VoiceOutbox.kt` (kept on the phone until Dreamshift has it: Retry and Delete in the chat, Send and Delete in New chat; a voice task's id is picked on the phone, so a retry never starts it twice); later sends wait for it (`SendOrder`, `Store.inOrder`), the chat's offline cache is `ChatCache.kt` | Same server side (voice.ts). |
| `Drafts`, `QuoteDrafts` | `Drafts.kt`: the reply box's text and quote per task, kept across leaving the task and app restarts; a reply that did not go out (also from a notification) comes back into it | Unpairing forgets them. |
| `Push.swift` (APNs, categories, actions, retract) | `FirebaseMessagingService`, notification channels per kind, actions | Data-only messages: the app builds the notification itself. |
| `MediaViewer.swift`, `AttachmentDraft.swift`, `FilePaste.swift` | `MediaLoader` (no image library) + a zoomable pager; Photo Picker; share target; images and files pasted into the reply box (keyboard image insert, clipboard; `ui/Paste.kt`, copied into `cache/paste`) and the attach menu's Paste | `/media`, `/api/upload`. |
| `UsageView.swift`, `SettingsView.swift`, `BehaviorView`, `NotificationsView` | Same screens (`ui/SettingsScreen.kt`, `ui/SettingsPages.kt`, `SettingsRules.kt`) | Links in the app open as a Custom Tab instead of SFSafariViewController. |
| `BotSheet.swift` | `ui/BotSheet.kt` (`BotRules.kt`) | Edits the Bot, routines with Run now / Pause / Resume, the work list read only. |
| `AccountSwitchView` (in `UsageView.swift`), the chat's limit row | `ui/AccountSwitchScreen.kt`, rules in `AccountRules` (`ConnectorRules.kt`) | From the chat's "Switch account" / "Sign in again" row and from Settings › AI cost; `/api/accounts/switch`, `/api/accounts/:id/relogin`. |
| `LoginsView.swift` (Settings › Access › Connectors), tab badges | `ui/ConnectorsScreen.kt`, rules in `ConnectorRules`; "!" on the Settings tab, a count on To-dos | "Sign in again" opens a Custom Tab (a plain `ACTION_VIEW` with the custom-tabs session extra, no library) that comes back through `taskdesk://logins`; Replace key in a password field. |
| Owner names (`Store.swift` people) | `PeopleRules` + `OwnerBadge` in the task list, the chat header and quotes | `/api/people`, only on a server with several people. |
| `LiveBrowserView.swift`, `LiveVideo.swift` | `LiveBrowser.kt` (WebSocket `/browser/<profile>` with a ticket), `LiveVideo.kt`, `ui/LiveBrowserScreen.kt`, `ui/LiveKeys.kt`, pure rules in `Live.kt` | Same listener upgrade (`mobileUpgrade`), no new server rights. |
| Protected: `VaultView`, `ApprovalPrompt`, `ApproveActions`, `MacGuard`, `WebLogins`, `OnePassword`, `SMSCodes` | Keystore (StrongBox when there) P-256 keys bound to `BiometricPrompt` | ECDSA P-256 / SHA-256 DER and the ECIES of `sealed.ts` work with Keystore (ECDH from API 31). The 1Password SDK and the Mac guard pairing are the biggest pieces. |
| TestFlight (`.github/workflows/testflight.yml`) | GitHub Actions: build + tests on every PR; signed APK as a release asset, later Play internal testing | |

## Phases

Effort in agent days (one focused task), plus what only the maintainers can do.

| Phase | What | Effort |
| --- | --- | --- |
| 1. Foundation (done) | Server: FCM in `push.ts` with tests. App: Gradle project, theme from `Theme.swift`, pairing (link + paste, Keystore), API client, task list with the four segments and the view rule (tests against `view.cases.json`), chat (messages, tool rows, markdown) with a plain reply, push registration and notifications that open the task. CI: build and unit tests on every PR, debug APK as an artifact. | 3–4 |
| 2. Cards and actions (done) | Dock: question card (single / multi, option + note, "?" Explain, remind chips, commands via `card-command`, approval link), done card (next steps, to-dos, Archive), folded past cards (`cardAnswers` rules); Later, Archive, Stop, Resume, rename; New chat (folder, place; the model picker moved to phase 3); the toast with Undo / Next; notification actions (answer the recommended option, Archive a done card). | 3–4 |
| 3. Daily use (done) | Model picker for New chat and a task, to-dos page and editor, voice messages and dictation, attachments (Photo Picker, camera, share target), media viewer, usage, Bots section, Settings › Chats, offline view-only, chat cache. | 3–4 |
| 4. Protected (done) | Keystore + BiometricPrompt keys; protected connectors (vault grants, Google/Microsoft sign-in), Mac guard pairing and grants, website logins (sealed tokens, 1Password SDK in a WebView), SMS codes (SMS User Consent API instead of the Shortcuts automation), card approvals. Needs a security review like the iOS ones. | 6–8 |
| 5. Live browser and release (done) | Server browser live view ("Decisions taken in phase 5"); signed release builds and Play Console internal testing from GitHub Actions ("Release (Google Play)" below); the install guide in SETUP.md. | 2–3 |

What only the maintainers can do (they hold the accounts): create the Firebase project (FCM key into the server's env file, the app's Firebase values as
CI secrets), a release signing key (CI secret), and a Google Play developer account (25 USD, once) for phase 5. Until
then the app installs as an APK from the GitHub Actions run and works without push.

## Decisions taken in phase 1

- Min SDK 28 (Android 9), target the newest stable SDK. Kotlin, Compose, Material 3, no cross-platform layer.
- Package `dev.dreamshift.mobile` (`namespace` stays `dev.taskdesk.mobile`); forks change `applicationId`.
- Firebase values come from Gradle properties (`taskdesk.fcm.*`), not a checked-in `google-services.json`: a build
  without them runs without push, like an iPhone build without the push entitlement.
- Polling every 4 s like the iPhone; no WebSocket for the task lists (the phone listener has none). Only the server browser's live view uses a WebSocket (phase 5).
- Every dependency pinned to an exact version that is at least 3 days old (the repo's supply-chain rule), Gradle wrapper
  with its checksum.
- Cleartext HTTP is allowed in the network security config only to 127.0.0.1: the app talks only to its own Dreamshift
  network node's proxy there.
- Notifications open the task.

## Decisions taken in phase 2

- The card rules are a port of `web/dock.ts` (`Dock.kt`: `dockOf`, `openDoneOf`, `cardAnswers`, `doneAnswers`,
  `replyArchive`, `readAnswer`, `combine`), tested in `DockTest` with the cases of `web/dock.test.ts`. Change them together.
- One open card, drawn as the last item of the chat like the web and the iPhone; a tap on an option sends it at once,
  a multi card ticks and sends "Send N". The reply box answers the open card (`askId`); picks never take its text along.
- Reminders: an option's or step's own `at` is resolved by the server (`step` / `askId`+`option`); the ⋮ menu's
  presets (in 1 h, in 3 h, tomorrow 9:00, Monday 9:00, `RemindTimes.kt`, tested) send `until`.
- The toast shows what happened for 6 s with Undo (where the action has one) and Next task (the oldest in Needs you).
- Notification actions, the iPhone's categories: a question's push gets a button for its recommended option
  (`td-ask-option`, the push's `answer` and `askId`), every task's push gets Reply (typed in the notification,
  `RemoteInput`, answers the open card) and Remind in 1 hour, a done card's push gets Archive (`td-done`);
  `NotificationActions` sends them without opening the app. A reply that fails waits in the task's reply box.
- Task list: Chats splits into "Needs you · n" and "Working · n" while something works; swipe left archives (To
  Scheduled for a scheduled chat, Unarchive in Archived), swipe right reminds in 1 hour (Unremind in Later), both with Undo
  in the toast, and a long press shows the same as a menu (owner's tasks only); pull to refresh; shadow rows on the
  first load and, while the list is read after coming to the front, a small sync mark once it takes longer than 800 ms (`ListStatus.kt`).
- Chat menu: Later › At… (date, then time), Unremind, Compact session (a Claude session while idle), Runs on (the
  places but Auto, when there is a choice; never incognito). A queued message shows Queued · Send now · Cancel. A Bot's
  chat starts with its tiles (Outcome, Shipped, Spend, Next; a tap opens its Bot sheet). Rules in `ui/ChatExtras.kt`
  (`ChatMenu`), tested in `ListChatTest`.
- Commands with `secret` are not run from the phone ("run it from the web"), as on the iPhone (`card-command` refuses them).

## Decisions taken in phase 3

- Four tabs at the bottom: Chats, Bots, To-dos, Settings (the Browser tab of phase 5 is gone: the live view opens full screen from a card or a link). Usage lives in Settings, next to Behavior; Settings › Environments › Connection has the connection and Disconnect (formerly Unpair); Settings › Maintenance has the version and updates.
- Model: New chat has a Model picker (Default, Automatic, every model of `GET /api/models` as "Provider · Model"); a
  task's ⋮ menu has Model…, which posts the `model` action (`provider: "auto"` for Automatic). The phone listener allows
  both (`server/mobile.ts`, tested in `mobileallow.test.ts`).
- To-dos: own to-dos and the open to-dos of done cards in one list by due day (Overdue, Today, Next 7 days, Later, No
  date), group chips to filter (+ makes a group, a long press removes one; "New group…" in the editor too), bucket
  heads that fold (kept on this phone), a folded "Done n" section where a tap makes a to-do open again, an editor for
  text, notes, group and due day (`TodoRules.kt`, the rules of `web/todos.ts` and `ios/Dreamshift/Todos.swift`,
  tested). A done card's to-do opens its task.
- New chat: the Automatic folder by default, Incognito when the server has it (`/api/me` `incognito`), and the task
  opens at once: the app picks its id (`NewTaskRules.kt`) and shows it while it uploads and starts; a failure takes it
  out again and says "Not started" with "Open New chat" (the text and files wait there). A voice task goes through
  the voice outbox.
- Voice: the mic records 16 kHz mono WAV (`Recorder`, `Wav` in `Voice.kt`); the recording bar sends it as a voice
  message (`/api/voice`, then the reply or new task with `voice`) or turns it into text in the box (`/api/dictate`).
  The mic shows only while the person's Voice input is on. RECORD_AUDIO is asked on the first tap.
- Attachments: the system photo picker (no storage permission), the camera through a FileProvider in the cache folder,
  or any file; each is uploaded (`/api/upload`, 50 MB, the listener's limit) and named in the message with the same
  "Attached files" text as the web (`Attachments` in `Media.kt`, tested). The share sheet (text, links, files) opens
  "Share to…" (`ui/SharePickerScreen.kt`: the task list, `TaskListScreen` with a `pick`, so its views, the Bots and Mine
  or Everyone; the search rule `ShareTargets.kt` with web/sharetargets.cases.json): New chat on top with them, or any
  session, whose chat opens with them in the reply box.
- Media: a card's `media` and file links to images and videos show in the chat, read through `/media` with the phone's
  token (`MediaLoader`, no image library); a tap opens them full screen (swipe, pinch and double-tap zoom, videos in a
  VideoView). Voice messages play from `/media?voice=`.
- Bots: the Bots section under Chats from `GET /api/bots`, grouped by company like the iPhone (`Bots.kt`, tested). A
  Bot idle between wake-ups is not listed in Scheduled.
- Settings › Chats: "Open the next chat after a decision" (this phone), "Show working chats separately" and Voice input
  (the person's settings on the server, `POST /api/settings/working-chip` and `/voice`). With the chip on, the list has
  five segments (Needs you, Working, Later, Archived, Scheduled).
- Settings follows the iPhone's SettingsView row for row (`ui/SettingsScreen.kt`; the pages AI providers, AI cost, Sessions
  and Reported bugs in `ui/SettingsPages.kt`, Notifications in `ui/NotificationsScreen.kt`; each with a summary on its row; the pure rules in
  `SettingsRules.kt`, tested). Sessions is its own page: the switches above, Offer bug reports on errors and Links.
- Notifications: the main switch (registers with `muted`), the status, the system's notification settings, Send a
  test notification (`/api/push/test`) and one switch per kind of `NOTIFY_KINDS`, sent as `off` (`Push.kt`, `NotifyKinds.kt`; the
  switches are this phone's, in its own preferences). The row reads All, 5 of 7, Off or Off in Android settings.
- Links: in your browser (default) or in the app, as a Custom Tab (an `ACTION_VIEW` intent with the Custom Tabs session
  extra, no androidx.browser dependency; `LinkOpening.kt`). Markdown links go through it too (a root
  `LocalUriHandler`), and a long press on a card's link opens it the other way once.
- Dictation: the text from `/api/dictate` goes through `/api/dictate/cleanup` (the raw text wins when that fails).
  Live text (Android 13 and later): while recording, the phone's own speech recognizer gets the same audio through a
  pipe (`EXTRA_AUDIO_SOURCE`, on-device when the phone has it) and shows what it hears above the recording bar; only a
  preview, the text that goes in still comes from the server. Language: the phone's language (when it is German,
  Spanish or French, else English), German, English, Spanish or French. Older phones show no preview.
- Usage: Claude accounts in their order with badges (In use, Limited, Skipped, Token rejected), "N chats running",
  when checked, pull to check now, "+" to add one; the other providers grouped by vendor with their model groups.
- Offline: when the Dreamshift does not answer, the app shows what it has and sends nothing ("Offline · view only").
  The task list and the last 30 chats (400 events each) are kept in the app's own files (`ChatCache.kt`, never backed
  up), so the app opens on them at once; Disconnect deletes them.

## Issues tab

- The issue tracker (docs/todos.md, `GET /api/issues`) as its own tab between To-dos and Browser, shown only while the
  phone listener answers it (a 404 or 403 hides it). The board shows one lane at a time (segments Backlog · You ·
  Agents · Done; Done is the last 14 days with "Show older"), the second view is the list by status (Done and Canceled
  folded); the view, the lane and Mine · Agents · All are kept on the phone. Group chips and search filter both.
- A swipe to the right marks an issue done (Undo in the toast); a tap opens its page (title, notes, status, priority,
  who does it, group, labels). "Agent" as who does it, or "Start with an agent", starts the agent's task through the
  to-do call (`POST /api/tasks` with `todo: {id}`) and opens it; an Agents row shows that task's live state.
- A new issue without group and labels goes with `tidy`, like the web's quick add. The rules are a port of
  `web/issues.ts` (`IssueRules.kt`, tested in `IssueRulesTest`): change them together.

## Local browser

The pages an agent opens with `ui` open_local_browser (`Task.localBrowserPages`) show like on the iPhone: the chat's Local browser button lists them (tinted while the newest is not shown yet), a page the agent opens while the chat is open is offered by a banner under the bar, and on a foldable or a two-screen phone the local browser stands beside the chat. `Panes.kt` (pure, `PanesTest`) decides the split: a separating vertical fold or hinge from Jetpack WindowManager (`androidx.window`) puts the chat on one side and the local browser on the other, else a window from 600 dp wide goes side by side, else the local browser is full screen. A task's files load from the node's loopback listener (`PreviewSession.kt`), whose bearer token the WebView never sees. Rules in `LocalBrowser.kt` (`LocalBrowserTest`).

## Decisions taken in phase 4 (Protected)

- One approval = the system prompt (`BiometricPrompt`: a strong fingerprint or face, or the screen lock; `secure/Keys.kt`,
  `Auth.confirm`). The platform API, no new AndroidX library. The texts say "fingerprint or face".
- Keys in the Android Keystore, StrongBox when the phone has one (else the TEE), never exportable, only while the phone
  is unlocked. The computer guard key signs once per prompt (the signature is the prompt's `CryptoObject`); the
  logins and accounts keys stay open for 10 s after a prompt (`Auth.VALID_SECONDS`), so one approval opens its few
  sealed tokens, as one `LAContext` does on the iPhone. The app never touches a key without showing the prompt first. Three keys: the computer guard key (P-256,
  signs grants, revokes, unpairs and the logins key texts: the same JSON texts as `server/macguardsig.ts`, sorted keys),
  the logins key (P-256 key agreement for the ECIES of `server/sealed.ts`; Android 12+, older phones get free vaults
  only), and an AES-GCM key for the protected accounts' refresh tokens (files in `noBackupFilesDir`, the account in the
  AAD). Crypto vectors from node in `CryptoTest` (also every box of `server/sealed.cases.json`, each opened for its own
  purpose only: `SealPurpose.RELEASE` for on-request tokens, `KEEP` for the phone's own; docs/logins.md "Sealed
  tokens").
- Phone-held accounts (until 2027-06-30, `PHONE_ACCOUNTS_UNTIL` in `server/vault.ts`): nothing adds new ones; the
  sign-in of one added earlier stays in the Keystore, and each approval mints one access token for that mode with
  `vault/OAuth.kt` `token` (`GET /api/vault?platform=android` gives the app its client). Their row points to Dreamshift ›
  Connectors, where "Sign in again on the server" moves them to the server. Its requests show only on the phone that
  holds its sign-in.
- Computer guard (each signature its own prompt, see the review below): the same commit-then-reveal pairing (one code covers the guard key, the computer's logins key and
  both nonces), the same "One approval lasts" choice (this phone's own setting), unpair (keep) and Turn off signed here.
  Its requests show only on the paired phone (any other phone's signature would be refused anyway).
- Website logins: tokens sealed to this phone's logins key, opened only after the prompt, used with the official
  1Password SDK (the same pinned files as the iPhone, `scripts/onepassword-sdk-android.sh` → generated assets, not in
  git) in a hidden WebView: an address that never reaches the network (`tdop.taskdesk.invalid`), assets only from the
  app, every other request refused, no file or content access, and the SDK's requests through a small JS bridge that
  OkHttp sends only to 1Password's hosts. What an approval signs is what the request shows (the signed text itself).
- SMS codes: no Shortcuts automation on Android, but the SMS User Consent API of Google Play services: while a request
  is open and the app is in front, Android asks once whether Dreamshift may read the next SMS; on Allow the code fills
  the field (kept in memory 10 min, never on disk). No SMS permission. Without Play services the code is typed.
- Approvals pop up over every screen (`ApprovalPopup`, one at a time, Later hides it here), a task's own requests show
  as a card in its chat (`ApprovalsCard`), and Settings has Access › Protected and Your computer (the latter on a
  server). A notification's `open: vault|mac` + `grant` opens the page with that request in front.

- Dreamshift's own vaults (docs/passwords.md, "On the phone"): Settings › Passwords and keys lists them; a vault
  opens with one approval (its `keep` box, then the fields on the phone), shows logins, cards, notes and one-time
  codes, and changes its level (less protection hands the key over once). While a vault is open, New login, Edit
  ("Generate a strong password") and Delete work on the phone: only changed fields go, each sealed here to the
  vault's key (`PwEdit` in `vault/Passwords.kt`, tested in `PwEditTest`). Dreamshift is also the phone's autofill
  service and, from Android 14, a Credential Manager provider (`autofill/`): locked suggestions from the cached vaults,
  each fill behind the approval in `FillActivity`. Tests `PasswordsTest` (a vault the real `pwstore.ts` made,
  `server/pwstore.cases.json` from `scripts/pwstore-cases.ts`).

### Security review (phase 4)

A review of the phase 4 code from the threat model of docs/logins.md (a hacked server must not get the phone to sign,
open or reveal what the person did not see). Fixed in this phase:

- Item-vault tokens: the phone remembers every vault it has seen as an item vault (and its own write tokens of vaults
  it added) and never hands such a token to Dreamshift, whatever a login request lists (`ItemVaults` in
  `vault/Approve.kt`). Before, a hacked server could slip an item vault's sealed token into a request's `sealed` and
  get it with one approval.
- OAuth endpoints: Google's and Microsoft's authorize and token addresses are fixed in the app (`OAuth.ENDPOINTS`);
  the server only names the provider, so it cannot have the refresh token posted elsewhere.
- Read approvals: the read scopes are the app's own (`OAuth.readScopes`), there is no fallback to an unscoped refresh
  for reading, and a token whose granted scopes include more than reading is not sent (`OAuth.onlyReads`, tested).
- The computer guard key works for one signature per prompt (Android 11+: timeout 0 with the `Signature` as the
  prompt's `CryptoObject`), so unlocking the phone opens nothing and no second operation can sign in someone else's
  window. Android 9 and 10 keep the 10 s window (a per-use key there refuses the screen lock). The logins key and the
  accounts' AES key stay time-bound (10 s; key agreement has no `CryptoObject` before API 33, and a rotated refresh
  token is saved in the same approval).
- The approval popup keeps the request it shows until it is decided or gone (a refresh never swaps it under the
  finger) and arms its Approve button 0.9 s after a new one appears. A computer request shows its whole command, and
  with an approval window says it opens every kind of access for all tasks (what the phone signs).
- SMS codes fill only from an SMS that came after the request showed on this phone (its own clock), with the start of
  the message shown, since the consent API gives no sender.
- The sign-in redirect ends the wait only with this sign-in's `state` (any app can open the redirect activity).
- FLAG_SECURE while Protected pages or a request are on screen; the read-only token field uses the password keyboard;
  the 1Password page has a CSP (`connect-src` only its own address: no WebSocket or fetch past the bridge).

Checked and fine: PKCE (S256) and state, the SMS consent intent (must resolve to Google Play services, no URI grants),
the WebView (own made-up host, bundled files only, no file or content access, bridge only to 1Password's hosts), the
signed texts as the only source of what a login or change card shows, commit-then-reveal pairing, on-curve checks,
no backups, no logs or clipboard.

Open, on all platforms (the iPhone has it too): the connector approval still trusts the server's endpoints and read
scopes. (The sealed box's AAD names its purpose since 06.12.2026, docs/logins.md "Sealed tokens".)

## Decisions taken in phase 5 (live view)

- The same protocol as the web (`web/Browser.tsx`) and the iPhone (`LiveBrowserView.swift`): `POST /api/browser/ticket`
  gives a one-time path, the app opens it as a WebSocket through the phone listener with the pairing token. Nothing new
  on the server; what is typed goes straight into the page and is never stored or logged in the app.
- Where it opens: the Browser tab (shown when the server has a server browser: `GET /api/browser` has a profile, or the
  server is shared), the globe in a task's top bar, and a card's `browser` link ("Open server browser · host"), which
  shows the task's tab on that address.
- The picture: JPEG frames, each one acked (no backlog on a slow link); video (WebRTC) once it plays, received by a
  small WebView (`LiveVideo.kt`) whose page is served from a made-up https origin by the app itself (WebRTC needs a
  secure origin) and which may load nothing else. Before the frames stop, the app checks with `PixelCopy` that the
  screen really shows the video; a WebView that cannot draw it (seen on emulators without a GPU) leaves the stage
  bare, and the app goes back to frames for that view (`videoFailed`, `Live.allBare`).
- Touch is native: a tap or a drag goes to the page as touch events in CSS pixels (`Live.toPage`), a long press opens
  the phone's own menu with what the page found (link, image, text), two fingers zoom up to 5× without a gap at the
  edges (`Live.zoomAround`, `Live.pan`), and a pan that hits the edge scrolls the page.
- Keyboard: a hidden view with its own input connection (`LiveKeys.kt`); the keyboard's type follows the focused field
  (email, url, number, tel, password); its composing text becomes Backspaces plus the new end (`Live.diff`), so
  autocorrect works. A key bar above it has Tab, Esc and the arrows.
- Fit (default on): the page is laid out for the stage (`viewport`), a "desktop site" switch in the ⋮ menu. Tabs: a
  strip under the address bar plus the list in ⋮; Back, Forward, Reload, New tab, Pause agents as on the web.
- The demo (`DemoLive.kt`) answers like a server browser with pictures in the app's assets (rendered from
  `android/demo-live/*.html`), so the live view can be tried and reviewed without a Dreamshift.

## Release (Google Play)

- Package `dev.dreamshift.mobile`, target SDK 36 (Google Play wants API 36 for new apps and updates since 31.08.2026).
  Play App Signing: Google holds the app signing key; we sign with an upload key (RSA 4096, alias `upload`), kept out
  of the repo (the maintainers' key store has a backup). A lost upload key is reset in the Play Console, not lost for good.
- `app/build.gradle.kts` signs `release` only when `TASKDESK_UPLOAD_KEYSTORE` (path), `TASKDESK_UPLOAD_KEYSTORE_PASSWORD`,
  `TASKDESK_UPLOAD_KEY_ALIAS` and `TASKDESK_UPLOAD_KEY_PASSWORD` are set; forks and debug builds build unsigned.
  `-Ptaskdesk.versionCode=` / `-Ptaskdesk.versionName=` set the version.
- `.github/workflows/android-release.yml` releases to internal testing (the `edge` channel, docs/RELEASING.md
  "Channels and promotion") every hour (at :27 UTC) when something in `android/` or `mesh/` changed on `master` since the last release tag
  (not at every merge: one upload per merge piled up), on `release/*` pushes, by hand (track, default `internal`; status `completed`, or `draft` while the
  app itself is still a draft in Play). versionCode = 100 + the run number (1 was the first bundle, uploaded by hand),
  the counter; versionName = `package.json`'s version, the same on every platform (docs/RELEASING.md, "Version
  names"; `android/VERSION` is its copy, so a version change starts a build; up to versionCode 182 it was
  `1.0.<versionCode>`). Builds `bundleRelease` (R8 on), keeps the AAB and `mapping.txt` as the run's artifact and uploads both to
  Play (`scripts/play-upload.mjs`, `changesInReviewBehavior=ERROR_IF_IN_REVIEW` so an internal upload warns and skips
  rather than canceling an active Play review when unsent Console drafts exist) with "What's new": the subjects of the `android/` commits since the last tag
  (at most 500 characters). Every completed upload is tagged `android-b<versionCode>` on its commit (its Play release is
  named "<versionName> (build <versionCode>)"), so the next run knows what is new; the older `android-v<versionName>`
  tags count too.
- Channels: internal testing is `edge` (the maintainers), open testing (track `beta`, opt in at
  https://play.google.com/apps/testing/dev.dreamshift.mobile) is `beta`, production is `stable`. A build moves on only
  through [Promote](../RELEASING.md#review-the-github-release-notes-before-publishing), which makes the
  newest `android-b*` (or older `android-v*`) build on or before the promoted commit that track's release (`scripts/play-promote.mjs`, Play
  Developer API edits, status completed, the release notes it had on internal, committed with
  `changesInReviewBehavior=ERROR_IF_IN_REVIEW`). It runs before the tag: while Google reviews earlier changes Play
  refuses, nothing changes, the job says "Android held" and nothing is tagged (promote again after the review, or
  without Android). The service account needs "Release to production, exclude devices, and use Play App Signing"
  (Play Console › Users and permissions) for production; without it the step says so and nothing is tagged either.
  Avoid releasing in the Play Console by hand: sending changes there restarts a running review too
  (docs/RELEASING.md, "Hold Android"). Public on Google Play means `scripts/play-public.mjs` says so (store page 200),
  checked every 3 hours by `.github/workflows/play-public.yml` against `PLAY_PUBLIC` in `web/phoneapp.ts`.
- Secrets in the GitHub environment `play` (used by `android-release.yml` and the Android job of `promote.yml`): `ANDROID_UPLOAD_KEYSTORE_B64`, `ANDROID_UPLOAD_KEYSTORE_PASSWORD`,
  `ANDROID_UPLOAD_KEY_ALIAS`, `ANDROID_UPLOAD_KEY_PASSWORD`. The Play upload uses no key at all: Workload Identity
  Federation (`google-github-actions/auth`) lets only this repository's `play` environment act as a Google Cloud
  service account that is invited in Play Console › Users and permissions with "Release apps to testing tracks" for
  this app. Its pool's provider is bound to the repository id (survives a rename) and the environment. Environment
  variables (not secrets) of `play`: `PLAY_WIF_PROVIDER` (`projects/<number>/locations/global/workloadIdentityPools/
  <pool>/providers/<provider>`) and `PLAY_SERVICE_ACCOUNT` (its email). Without them the run only builds the signed AAB
  and says so. A fork sets up its own pool and service account (Google's org policy blocks service account keys by
  default, so this is also the path that works on new Google Cloud organizations).
- Push: the release build gets the app's Firebase values from the `play` environment's variables `FCM_APP_ID`,
  `FCM_API_KEY`, `FCM_PROJECT_ID`, `FCM_SENDER_ID` (not secret: they end up in the APK); the server sends with the
  project's service account key (`TASKDESK_SECRET_FCM_KEY`). A build without them runs without push and says so.

### The Play Console

- Account: an organisation account (not a personal one, so no 12-tester closed test is needed before
  production). App `dev.dreamshift.mobile`, production in 177 countries and regions, managed publishing off (an approved
  review goes live at once).
- Store listing assets in `android/play/`: phone screenshots (1080 × 1920, from the demo, see its README), the feature
  graphic (1024 × 500, `feature.html`) and the 512 px icon. The texts live in the Play Console (Grow users › Store
  presence › Store listings).
- Data safety (App content): data is collected: device or other IDs (the push token, for app functionality, sent to
  the person's own Dreamshift); nothing shared with third parties; encrypted in transit; no account creation in the
  app. The live view, tasks and messages go only to the person's own server, which the developer never sees.
- Content rating (IARC): category "All other app types", "the app features or promotes online content", no other
  descriptors: Everyone / PEGI 3 / USK 0. The live view is covered by the online content answer.
- Privacy policy: `https://dreamshift.dev/privacy` (also linked in the app, `ui/Privacy.kt`).
- Sign-in for the review: App content › App access points the reviewers to "Try the demo" ([../android.md](../android.md),
  "The demo, push and privacy").

Files: `Pairing.kt` (join link, old-code check, Keystore token), `api/` (models, client), `ViewRule.kt` (the list rule),
`Dock.kt` (card rules), `RemindTimes.kt` (reminder presets), `Store.kt` (polling, reply, actions, toast), `ui/` (theme,
pairing, list, chat, cards, new task, markdown), `push/` (FCM token, notifications, notification actions).
