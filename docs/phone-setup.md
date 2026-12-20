# Setting Dreamshift up from the phone

The phone app (iPhone and Android) sets Dreamshift up as fully as the desktop app does (issue TAS-291): a fresh app can
create a server, follow its install, join it, run the welcome tour and the setup chat with its checklist, through
the same setup wizard as the desktop app (TAS-279). The phone
is only a companion where a computer is really needed, and it says so: computer use (Cua Driver), the import from a
computer, Chrome for agents, keeping a computer awake and the desktop app itself. For those items the checklist shows
the reason and a join code for the desktop app.

## The same wizard as the desktop app

The phone runs the desktop app's setup wizard (`web/setupflow.ts`, every screen in `docs/setup-flow.md`): the same
screens in the same order, with the same titles, main buttons, words and Back. Its own copy of the flow
(`ios/Dreamshift/SetupFlow.swift`, `android/…/setup/SetupFlow.kt`) is tested against `web/setupflow.cases.json`, which
`node scripts/setup-flow-doc.mjs` makes from `web/setupflow.ts` (every path a phone can take, each step with the screen
it leads to, where Back goes, the hosting company and the phase bar). The rule: `.claude/rules/setup-parity.md`.

What a phone leaves out, and why (`PHONE_WHY` in `web/setupflow.ts`):

- **P0, the keyboard demo**: it teaches the desktop app's keys; a phone has no keyboard. After the join the phone starts at
  P1, the name.
- **P4 Bring your work, P5 computer use, P6 the macOS permissions**: they are about a computer. The setup checklist
  shows their reason and a join code for the desktop app.
- **ChatGPT and Google Gemini on P2**: their sign-in runs in a terminal on the server, which the phone has not. The
  phone says to sign in there from the desktop app or a browser (Settings › AI providers) and goes on by itself once a
  model is connected. Claude (its sign-in page and code) and OpenRouter (a key) connect right on the phone.

What only a phone has: **Try the demo** below S1, and on J1 the invite link can be **scanned as a QR code**.

### Before the phone has a server (S1…S9, J1)

- **S1** “Your agents need a computer that never sleeps”: Set up a server for me (recommended, preselected), or
  I already have a server › Dreamshift is not on it yet (S8) / Dreamshift is already on it (J1). Try the demo below.
- **S2** the hosting companies Dreamshift rents at (Hetzner in Europe, DigitalOcean elsewhere first) and Another
  hosting company (S6). **S3** the company's API key (pasted, sent once to the engine), or Create the server by hand
  instead (S7). **S4** location and size, Rent server for {price}/month: it cannot be undone, Back does not lead behind it.
- **S6** the other hosting companies (each with its setup text) or Let my coding agent do it (S9). **S7** the steps at
  that company with its setup text; at Hostinger also “Let Dreamshift set it up with an API key” (S3 for a VPS bought
  there). **S8** the one command. **S9** the prompt for a coding agent. These four start the engine's setup watch
  (`setupStart`) and move on to S5 by themselves once the server reports.
- **S5** the install, live; a server the phone created (Create my server) joins by itself once its invite link is there
  (`joinsAtOnce` in `electron/setupwatch.cjs`); any other setup's Connect to my server asks once (“Connect to your new
  server?”) and joins. **J1** the invite
  link, pasted or scanned.

A setup that already runs opens at S5 (the app was closed). Back is on every screen that has a screen before it.

### After the join (P1…P7)

The server's tour (`GET`/`POST /api/onboarding`) with the steps hello, use, model, github, intro, drawn as the
wizard's P1, P2, P3 and P7: **P1** “What should your agents call you?” with the first name and “What will you use
Dreamshift for? Pick one or both.” (Everyday work, Coding; neither ticked at first). **P2** “Connect your AI
account”: required on a server, no Skip. **P3** “Connect GitHub” only when Coding is ticked, by device code,
Skip for now. **P7** “Nice work, {name}. Now let’s make Dreamshift yours.”: Start setup with my agent (`then: "agent"`)
or Look around first (`then: "none"`).

## Create my server on the phone

The phone runs the desktop app's own files, unchanged, in a hidden web view: `electron/cloudcreate.cjs` (the provider
adapters), `electron/createflow.cjs` (the flow: one server per Create, the pending record, the lookup by request id),
`electron/setupwatch.cjs` and `electron/setupclaim.cjs` (the setup token, the sealed reports of the setup relay),
wired up by `electron/phonesetup.cjs` and loaded by `electron/phoneloader.js` (a small `require` with the little of
Node these files use). `scripts/phonesetup-bundle.mjs --write` puts them into one file for both apps
(`ios/Dreamshift/phonesetup.bundle.js`, `android/app/src/main/assets/phonesetup.bundle.js`); `pnpm test` fails when a
copy is out of date, so a change to these files reaches the phones in the same PR.

The app does the network calls (`request`: a web view could not call a provider's API across origins), https only,
and keeps three records the flow asks it to (`persist`): the pending record (request id, provider, the setup token;
never the provider token), the setup being watched and the servers made and not joined yet, in the phone's secure
storage (Keychain, Android's encrypted preferences). The provider token is pasted into the app, sent once with the
`token` action and lives only in the web view's memory, as in the desktop app.

The phone cannot send UDP from a web view, so 3478/udp is not checked from the phone (443/tcp is, as on the
computer).

## The join with a computer's code

A computer's join code has no phone-listener token. The phone joins the Dreamshift network with it (target port 80, the
web UI, where the network names the person), asks for its own token with `POST /api/mobile/token`
(`phoneTokenReply` in `server/mobile.ts`: the person only, never an agent; `{token, target}`), then talks to the phone
listener on `target` (5272) with that token. The node's state folder is per control host, so the node keeps its keys.

## Type the code

When the phone cannot scan (no camera, camera denied, a blurry screen), Add phone (Settings › Environments ›
Dreamshift network, ⇧I) also shows the server's address and a short one-time code under its QR code, each with Copy:
`192.0.2.10` and `ABCD-EFGH-JKMN`. On the pairing screen and the setup's J1, "Type the code instead" takes both.

- The code is 12 signs of Crockford's base32 (no I, L, O or U; typed any case, with or without dashes or spaces,
  O read as 0 and I or L as 1): 60 random bits. The address is the server's public network name (the bare IP for the
  default `<ip>.sslip.io`, which the phone adds back) and its port when it is not 8444. Shared rules:
  `web/paircode.ts` with `web/paircode.cases.json` (web test and Android `PairCodeTest`).
- The server keeps the code in memory next to the phone's invite link and its one-time network key
  (`server/paircodes.ts`): valid at most as long as the link (30 minutes), used once, and gone once that key was used
  (the QR code was scanned; checked before every answer), when the same person makes a new phone code (one open code
  per person) and when the box or dialog that shows it closes (`DELETE /api/mesh/join`). `POST /api/mesh/join` with
  kind phone returns `short` {address, code} only while the server's own sign-in address (`server/signinreturn.ts`,
  `TASKDESK_SIGNIN_PORT`, 8444 by default) listens and was reached from outside; listening but never reached, it
  returns `shortPort` and the page asks to open that port instead.
- The phone asks `GET https://<address>/pair/<code>` there (no redirects followed) and gets `{link}` (404 JSON: wrong,
  used or expired; 429 with Retry-After: 10 wrong tries from one address, IPv6 counted per /64, in 10 minutes; there
  is no limit for all addresses together, so nobody can lock typed codes for others). It uses the link only when its
  control host is the address typed, then pairs as with a scanned code. A server without the route answers a plain
  404: the app says to scan or paste the link instead.
- The iPhone app does not take a typed code yet (it scans or pastes the link).

## The tour and the checklist

After the join the app runs the server's welcome tour (`GET`/`POST /api/onboarding`, above): it registers its steps
(hello, use, model, github, intro), the model step adds a Claude account or an OpenRouter key with the same flow as
Settings › AI providers, and
GitHub signs in by device code (`POST /api/github/login`, then `GET /api/github/login/<id>` for the one-time code,
`server/ghdevice.ts`). Finishing starts the setup chat (`then: "agent"`), which has the checklist
(`GET /api/setup-items`) as a sheet: per item I did it, Later and No; an item with `phone` (`server/setupitems.ts`)
shows its reason and a computer join code (`POST /api/mesh/join`). The phone listener allows these calls
(`allowed` in `server/mobile.ts`).
