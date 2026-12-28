# WhatsApp

Talk to your Dreamshift agent from WhatsApp, like to an assistant in a chat. You write (or send a voice note) to a WhatsApp number, and your agent answers there. It has the same access as your other Dreamshift chats: the same connectors, the browser, schedules and files.

## What you need

- A second WhatsApp account with a number of its own for Dreamshift. Never link your own WhatsApp: a WhatsApp account cannot chat with itself, and you write to the assistant from your own one. The easiest way: install **WhatsApp Business** as a second app on your phone and register it with a second number (a second SIM, an eSIM or a prepaid number).
- A phone with that second WhatsApp, for the link step only.
- `ffmpeg` on the machine that runs Dreamshift, for voice notes.

## Link a number

1. Open Dreamshift › Settings › Messenger apps › WhatsApp (key `⇧H`, or ⌘K › "Add WhatsApp").
2. **Step 1:** type your own WhatsApp number with its country code (e.g. `+1 555 0100`). It goes on **Who may write to the assistant** and is never linked.
3. **Step 2:** set up the second WhatsApp (WhatsApp Business with a second number) and tick that you did.
4. **Step 3:** choose **QR code** (or **Code by phone number** when you cannot scan this screen). In the second WhatsApp: Settings › Linked devices › Link a device. Scan the QR code, or tap "Link with phone number instead" and type the 8-character code.
5. The page turns to **Linked**, and the WhatsApp row in Settings shows the same state.

Dreamshift refuses your own number as the linked one: a pairing code for it is not made, and a QR code scanned with your own WhatsApp is logged out again at once, with a note what to do instead.

Now write to the Dreamshift number from your own WhatsApp.

## In the chat

- Write or speak as in any chat. Voice notes are transcribed; photos and files up to 100 MB reach the agent. When a file or voice note does not load, your text still does, and one line says so.
- Questions come with numbered choices: answer `2`, or `1, 3` (also `1 and 3`, `1 und 3`, `1 y 3`, `1 et 3`, and full-width digits such as `２` or `１，３`), or in words.
- `/new` starts a fresh chat, `/stop` stops the agent, `/help` lists the commands.
- Messages you send while Dreamshift is off, asleep or offline reach the agent once it is back, in the order you sent them. Messages more than 24 hours old do not run, and one line in the chat says so. Commands and numbers follow the same rule.
- The agent can set up routines with you (a morning briefing, reminders before appointments). They are ordinary Dreamshift schedules of that chat; you can end them there.
- That chat does not show in the chat lists or in Needs you. In the app it is the Personal Assistant under Bots (the sidebar's Bots list and All Bots); a click opens its chat, and what you type there goes to WhatsApp too.

## Who can reach your agent

Only the numbers on your allowlist. Every other sender, every group, status and channel is ignored without an answer. Only you change the allowlist, in the app (Settings › Messenger apps › WhatsApp); an agent can only suggest a number to you on a card. On a shared server another person can share your number: you make a one-time code in Settings › Messenger apps › WhatsApp › Share this number (`POST /api/whatsapp/invite {person}`, valid 24 h; only you, never an agent) that they send from their WhatsApp; from then on their messages go to their own agent, never to yours. The code joins only a number the other person put on their own allowlist themselves (in their Settings › Messenger apps › WhatsApp): you see the code, so a code alone never decides whose agent a number reaches. A code from any other number joins nothing and gets one line that says what to do. Their number stays on their own list, where they can see it; taking it off cuts it from your line at once. Unlinking your number ends every share of it. You always see what goes over your number: it is your WhatsApp account.

## Where the data is

- `<data>/whatsapp/<person>/config.json`: the allowlist, the chat, settings.
- `<data>/whatsapp/<person>/auth/`: the linked-device keys (folder mode 0700). Whoever has these can read the number's chats.
- `<data>/whatsapp/<person>/chat/YYYY-MM.jsonl`: every message in and out, so the agent can look up older messages.
- The chat's own folder in your home (default `~/.claude/wa`): the agent's notes for the chat (`threads.md`, reminder lists). To use another folder, set `"notes": "assistant/wa"` (relative to your home, or `~/…`) in `config.json`. A path outside your home is ignored.

`<data>` is `~/.taskdesk` on a Mac, or the server's `TASKDESK_DATA`.

## Risks

- Dreamshift links through the WhatsApp Web protocol with an open-source library ([Baileys](https://github.com/WhiskeySockets/Baileys)). This is not WhatsApp's official Business API, and WhatsApp's terms do not allow automated clients. WhatsApp may limit or ban a number that acts like a bot. Use a number you can lose.
- The linked device can read every chat of that number. Dreamshift passes on only the allowlisted 1:1 chats, but the keys on disk give full access: keep the data folder private.
- Your agent acts with your access. Anyone who can write from an allowlisted number (for example with your unlocked phone) can ask your agent to do things.

## Unlink or turn it off

- Unlink: Settings › Messenger apps › WhatsApp › Unlink. Or on the phone: WhatsApp › Settings › Linked devices › Dreamshift › Log out. Dreamshift then forgets the keys.
- Turn it off for everyone on a server: start the service with `TASKDESK_WHATSAPP=off`. The app then hides WhatsApp, and no link connects.

## API

- `GET /api/whatsapp`: the cheap state, `{ available, linked, state, number, allowed }`. `number` is masked (`+15 ••• 100`), `allowed` is the count of allowed numbers, `state` is `off`, `linking`, `connecting` or `connected`.
- `GET /api/whatsapp/status`: the whole state for the settings page (the allowlist, the QR code while linking).
- `POST /api/whatsapp/link {phone?}`, `/unlink`, `/allow {numbers}`, `/new`, `/send {text}`, `/react {emoji, to?}`, `/invite {person}`: see `server/routes/whatsapp.ts`.
