---
paths:
  - "server/settings.ts"
  - "server/setaside.ts"
---

`server/settings.ts`: the person's name, whether they saw the tour, keep awake (`~/.taskdesk/settings.json`). On a shared server the name always comes from people.json, also after an admin renames someone (the cached settings refresh it).

A data file that does not read (cut off, a hand edit, a disk error, the wrong shape) is never saved over: `setAside` in `server/setaside.ts` moves it to `<file>.broken-<time>` and logs it (a parse error by its kind only, never the content), and the module starts empty. Only a missing file is a first start: `setAside` itself leaves it alone (returns null), so a caller passes every read error straight to it. The one way for every data file (settings, providers, vault, tasks, accounts, places, webhooks, push and web push lists, retro, migrations, site logins, connseal, WhatsApp config, mesh shares; the Mac guard starts ON after one). Tests `server/setaside.test.ts`.

**Server recommendation card (all apps):** while Dreamshift runs on one computer alone (not a server, no other saved server, not the demo), the top of Settings shows a card (badge Recommended, "We highly recommend using Dreamshift with a server", why, button "Set up a server"). Web/desktop: `serverHint` of `web/Settings.tsx` (App passes `servers.add`: the desktop app's server wizard, the browser's address dialog). iPhone: `serverHint` in `NewTaskView.swift`, Android: `ServerHint` in `SettingsScreen.kt`; on the phones the button opens Add server (the pairing screen). It is not a spec row, so the settings spec does not list it.

Small JSON files are written whole with `writeJson` and read with `readJson` (`server/jsonfile.ts`: temp file renamed over, owner-only; a broken one is set aside). No new inline temp-file-and-rename copies. Rule 1: no extra machinery for a full disk (a failed write throws; the to-do store does not roll back its cache for it).
