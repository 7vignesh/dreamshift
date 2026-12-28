---
paths:
  - "server/authevents.ts"
  - "server/auth/refresh.ts"
  - "server/authevents.test.ts"
  - "server/claudelogin.ts"
  - "server/accounts.ts"
  - "server/runner.ts"
  - "server/providers.ts"
  - "server/routes/accounts.ts"
---

**Sign-in log** (`server/authevents.ts`, tested in `server/authevents.test.ts`): every sign-in, renewal, refusal and sign-out of an AI provider's login is one JSON line in `<data>/auth/YYYY-MM-DD.jsonl` (folder 0700, files 0600) and one `[auth] …` line in the service log. It is the evidence for the login rework: which provider and account signs out, how often, after what, and how many turns ran on that login at the time.

- `recordAuthEvent({provider, account, person, kind, reason?, task?, concurrent?, detail?})`, kinds `signed_in`, `renewed`, `renew_failed`, `rejected`, `signed_out`. It never throws. `recordSignIn(provider, account, person, how, detail?)` writes a `signed_in` row with `detail.how`.
- Never a secret: `reason` and every string in `detail` pass `redactAuthText` (the one key mask `maskSecrets` in `server/secretmask.ts`: known key prefixes, JWTs, Google `ya29`/`1//` tokens, `Bearer …`, `token=`/`api_key:`/`"refresh_token":"…"`-style values, secret flags; plus `code=` values, any run of 32+ characters with letters and digits and any of 48+; keeps 300 characters). Put only plain facts in `detail` (times, sizes, flags), never a token, code or key, also not one that "looks safe".
- Where it is written: sign-ins (`signed_in`, `detail.how`): Claude's setup-token flows (`setup-token`: single computer `startAddAccountLocal`, shared server `startAddAccount`), its full login (`loopback` or `paste`, `detail.connectors`), the move (`moved`, `adoptMovedAccount`) and "Use Claude from {computer}" (`from computer`, `adoptComputerAccount`) in `server/accounts.ts`; every provider sign-in that ends in `completedLogin` in `server/routes/accounts.ts` (`browser`: Codex's app-server sign-in; `terminal`: a login command that exited 0, also the single computer's Claude `account add`; `key`: a typed key; written once its status check is back, not for a Codex or Antigravity sign-in the duplicate check undoes), only for kinds claude, codex, antigravity and acp (tests `server/claudelogin.test.ts`, `server/localaccounts.test.ts`, `server/providersigninroute.test.ts`); Claude and Codex renewals through the refresh service (`server/auth/refresh.ts`, `auth-refresh` note: `renewed` / `renew_failed` with `force`, `reason`, `terminal`, `status` and the adapter's facts, Claude's `leftMs` with person null at that layer); Claude refusals in `server/accounts.ts` (`mpTokenRejected`, `accountProblemHit`, the single-user `serverTokenRejected`); Codex, Antigravity and ACP sign-outs in `server/runner.ts` (`noteSignedOut`, with `turnsOnSameLogin` as `concurrent`, and the login file's facts from `loginFileFacts` in `server/providers.ts`: exists, size, modified time, last refresh, Codex `authMode`, expiry, whether a refresh token is there; never its values; skipped for shared (Codex and agy/ACP `sharedLinux`), incognito, computer and SSH-place turns; `noteSignedOut` never throws into `settleTurn`: a failed lookup still writes the row).
- Kept `KEEP_DAYS` (90) days: older day files go on the first write of a day; a read never goes further back and returns at most the newest 5000 rows.
- Read: `GET /api/auth-events?since=&until=` (ISO times, default the last 7 days) returns `{summary, events}` with the caller's own rows; `all=1` from a server admin returns everyone's.
