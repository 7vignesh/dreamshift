# The iPhone and iPad app: build it with your own Apple team

Get the app from the [App Store](https://apps.apple.com/app/id6838464799) (Dreamshift: AI Agents), or try the newest builds in the [beta on TestFlight](https://testflight.apple.com/join/5MjGPRa6). Its first
screen has Try the demo (the same sample chats as the other apps, from `web/demo.json`; nothing leaves the phone; Leave the demo
in Settings) next to the pairing. Paired with your own Dreamshift, it
gets push notifications through the Dreamshift push relay. They are end-to-end encrypted: the relay and Apple only see
"A chat needs you", and the app decrypts the real text on the phone ([push-relay/README.md](../push-relay/README.md);
`TASKDESK_PUSH_RELAY=off` turns it off). The app itself reaches only the Dreamshift server you pair it with, over the Dreamshift network ([mesh.md](mesh.md)); it needs a server (a Dreamshift on a computer alone has no phone app).
The rest of this page is for building the app yourself on a Mac with Xcode and your own Apple ID. A build of your own
uses your own push key and never the relay.

Maintainers: how the TestFlight and App Store builds are made and released, and the app's security review, are in
[maintainers/iphone.md](maintainers/iphone.md).

What you get: the chat lists, each chat with its question and done cards, replies (typed or dictated), new chats, and the
approvals (website logins, payments, jobs on your computer) with Face ID. With a paid Apple developer team, push notifications too.

## What you need

| | Free Apple ID | Paid Apple developer team (99 USD / year) |
| --- | --- | --- |
| The app on your iPhone and iPad | yes, runs 7 days, then build again | yes, a year per build |
| Push notifications | no: open the app to see what needs you | yes, with an APNs key (below) |
| Install without the cable later | same Wi-Fi as the Mac | same Wi-Fi, or TestFlight |

- A Mac with Xcode and its iOS platform: `xcodebuild -downloadPlatform iOS`, and `brew install xcodegen`.
- Your Apple ID in Xcode › Settings › Accounts (a free one works).
- On the iPhone: Developer Mode on (Settings › Privacy & Security › Developer Mode; it shows after the first cable
  connection with Xcode).
- A Dreamshift server with the Dreamshift network ([mesh.md](mesh.md)); the app carries the network inside it, there is no
  other way in.
- This repository on the Mac (`~/Source/taskdesk`), with `pnpm install` done.

## Build and install

1. Connect the iPhone by cable and unlock it.
2. In the repository:

   ```bash
   TASKDESK_BUNDLE_ID=com.yourname.taskdesk pnpm mobile:install
   ```

   Pick any bundle id of your own (reverse domain, e.g. `com.yourname.taskdesk`); the default one belongs to another
   team, so Xcode would refuse it. The script finds your team from the "Apple Development" certificate Xcode made
   (`TASKDESK_TEAM=<team id>` picks another one), builds, installs on every paired iPhone and iPad it finds, and pairs
   the app when `TASKDESK_PAIR` holds a phone code (below).
3. Once the app is paired with a server it asks for notifications (allow them if your build has push; the setup
   screens before never ask) and may ask to find devices on the local network (allow it: a direct path to Dreamshift
   can need it).

Put the settings into `~/.taskdesk/mobile.env` once, so later runs need no variables:

```bash
TASKDESK_BUNDLE_ID=com.yourname.taskdesk
```

To update the app: `git pull`, then `pnpm mobile:install` again. The pairing stays. Without the cable it installs
when the iPhone is unlocked and on the same Wi-Fi as the Mac.

## Pair it with your Dreamshift

In the web UI of your server press `⇧I` (or ⌘K → "Connect phone", Settings › Environments › Add › Add
phone) and scan the phone code on the app's first screen: one scan joins the Dreamshift network and pairs. When the camera
cannot scan, "Paste the code instead" takes the copied link. `TASKDESK_PAIR='taskdesk://join?…'` with that code pairs
right after `pnpm mobile:install`; without it (`skip`, the default) the app keeps the pairing it has. An old Tailscale
code (`taskdesk://pair?…`) no longer pairs; the app says how to get a phone code.

A code is good for one phone for 30 minutes and holds a key: never share it or put it in a chat before it is used.

## Push

The App Store and TestFlight app needs nothing here: it gets its notifications through the push relay (above). For a build of your
own, push notifications need two things: a build signed by a **paid** team, and that team's **APNs key** on the
Dreamshift side. Apple only takes a notification for an app from the key of the team that signed it, so each person or team who
builds the app uses their own key.

1. Build with your paid team: `pnpm mobile:install` tries a build with push first (`TASKDESK_PUSH=auto`, the
   default) and says at the end whether push is in it. A free Apple ID cannot sign push; the script then builds
   without it by itself. `TASKDESK_PUSH=off` skips the try.
2. At developer.apple.com › Certificates, Identifiers & Profiles › Keys, make a key with "Apple Push Notifications
   service (APNs)" and download the `.p8` file (you can download it only once). Note its Key ID and your Team ID.
3. Give it to your Dreamshift server: `sudo ./scripts/push-key.sh` (asks for the Key ID, the Team ID and the key text,
   then restarts Dreamshift). Add `TASKDESK_APNS_TOPIC=com.yourname.taskdesk` (your bundle id) to `/etc/taskdesk/env`.
4. In the app: Settings › Notifications › Send a test notification.

Without push the app still works fully: Settings › Notifications says why there is none ("Not in this build", or
"Dreamshift cannot reach this phone"), and every question, approval and done card waits in the app until you open it.
The web UI and the desktop app can notify you too (⌘K → "Browser notifications: on").

## Optional parts

- **Connectors that ask you** (Settings › Connectors › Connectors that ask you): approve each chat's use of a connector
  at the level "Asks you" with Face ID. They are added in Dreamshift › Connectors; every sign-in stays on the server. A
  Google or Microsoft account added on the iPhone earlier keeps working until 2027-06-30 and asks to be signed in
  again on the server.
- **Website logins from 1Password** with Face ID approvals: docs/logins.md.
- **SMS codes** an agent may fill: a Shortcuts automation on the iPhone, docs/logins.md "SMS codes".
- **Share to Dreamshift:** the share sheet of any app (Safari, Photos, Files, Mail) has Dreamshift; it opens "Share to…",
  like WhatsApp's chat picker: New chat right on top, then the chat list itself, so any chat can take it: the same
  views (Chats with the Bots, Later, Archived, Scheduled), Mine or Everyone on a shared server, and a search. New chat opens
  with the shared text, links and files attached; an existing chat opens with the files attached and the text in the
  reply box, so you write your message there (an archived chat or one in Later comes back when you send). The Android app's
  share target does the same (the search rule is `web/sharetargets.ts`). The share extension
  (`ios/DreamshiftShare`) hands them to the app through an App Group (`group.<bundle id>`, `ios/Dreamshift/ShareInbox.swift`),
  which the signed builds (TestFlight, `pnpm mobile:install` with push) register by themselves; a build without
  entitlements has no share target.

## When something goes wrong

- **"No Apple Development certificate":** sign in with your Apple ID in Xcode › Settings › Accounts, then run again.
- **"No paired iPhone or iPad found":** unlock it and connect the cable; the first time, trust the Mac on the iPhone and
  open Xcode › Window › Devices once.
- **The app says "Offline":** the server's relay (443/tcp) is not reachable from the phone's network,
  or the phone was removed in Settings › Environments; connect again with a new phone code (⇧I on the server).
- **The app stopped opening after a week:** a free Apple ID signs for 7 days. Run `pnpm mobile:install` again.
- **Two Dreamshift apps on the iPhone:** you installed under two bundle ids. Keep one `TASKDESK_BUNDLE_ID` and delete
  the other app.
