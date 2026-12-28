---
paths:
  - "server/auth/refresh.ts"
  - "server/auth/refresh.test.ts"
  - "server/claudelogin.ts"
  - "server/codexfresh.ts"
  - "server/codextokens.ts"
---

**Refresh service** (`server/auth/refresh.ts`, tests `server/auth/refresh.test.ts`): one service renews every AI provider's login. Each provider is an adapter (`RenewAdapter`): `list` (the logins to keep fresh on the schedule; none for a provider renewed only on demand), `dueAt` (when a login is due, null when there is nothing to renew), `renew` (resolves with what the caller needs, throws a `RenewError`), optional `fingerprint` (a hash of the current refresh token, never the token) and `detail` (plain facts for the sign-in log). Adapters register when their module loads: Claude in `server/claudelogin.ts` (`claudeRenewal`), Codex in `server/codexfresh.ts` (`codexRenewal`). Antigravity follows in the login rework's phase 5.

- One renewal per login at a time (`inFlight`, key provider + person + account): every caller of the same login gets the same promise (parallel turns, the schedule, Codex's token broker).
- `RenewError.terminal`: the provider refused the refresh token for good (Claude `invalid_grant`). The service keeps the error with the fingerprint and throws it again without asking the provider (`refusedNow`), and the schedule skips it, until the fingerprint changes (a new sign-in). Without a fingerprint a terminal refusal stays until the restart. Claude's error keeps `grant` for `accounts.ts`.
- A renewal for a refused access token (`why.refused`): the service keeps the fingerprint it left until a token of the login works (`worked`). Refused again with that fingerprint, the login is refused for good (terminal, like `invalid_grant`), so an account the provider keeps refusing never loops on renewals. `running(l)` is the renewal under way: a caller that needs a token waits for it instead of taking the one it replaces (`freshToken`). Tests in `server/claudelogin.test.ts`.
- A passing failure (network, 5xx, a hang past `deadlineMs`, 60 s live) makes the schedule wait `FIRST_BACKOFF_MS` (5 min), doubling up to `MAX_BACKOFF_MS` (6 h); a success ends it. A caller that needs the token now (`force`) does not wait for the back-off.
- The schedule (`start`, index.ts: every hour, first 1 min after the start, not in the demo): each adapter's due logins one after the other; a round never overlaps the last one.
- Every renewal is one row in the sign-in log (`authevents.ts`): `renewed` or `renew_failed` with `reason`, `detail.force`, `detail.reason` (`scheduled`, `due`, `forced`, `before copy`, `codex asked`), `detail.terminal`, `detail.status`, the adapter's facts (`leftMs` for Claude; `ageDays` and `by` for Codex).
- Claude is renewed only on demand (`freshToken`: when its token ends within `RENEW_BEFORE`, 3 h, or forced); its `list` is empty, so no behaviour change on the schedule. Codex lists every person's own logins on a shared server (`perPerson()`), due `FRESH_DAYS` (6) after their last renewal (`codex-fresh` note).
