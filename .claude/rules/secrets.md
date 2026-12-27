---
paths:
  - "server/secrets.ts"
  - "server/kitlink.ts"
  - "server/secretmigrate.ts"
  - "server/secretusage.ts"
  - "server/routes/secrets.ts"
  - "kit/lib/secrets.mjs"
  - "kit/lib/vaultlink.mjs"
  - "kit/lib/migrate.mjs"
  - "kit/test/migrate.test.mjs"
  - "server/secrets.test.ts"
  - "kit/test/vaultlink.test.mjs"
  - "web/Secrets.tsx"
  - "web/secretlist.ts"
  - "web/secretlink.tsx"
  - "web/css/secrets-page.css"
---

Secrets (Settings › Passwords and keys › Keys, docs/secrets.md): keys for programs and agents are vault items of kind `secret` in the person's vaults "Keys", "Keys (asks you)", "Keys (never for agents)" (`server/pwstore.ts`; levels as for passwords). `secretsVault` never picks a vault that no device of now opens (`vaultOpens` in `server/pwstore.ts`; a replaced phone): a key moved there would be lost, so it makes "Keys (asks you) 2"; `putSecret` puts a new value for a key in such a vault there too.

- One reader per side: the service `serverSecret(person, name)` (Fills at once only; providers, voice, messengers), the kit `readValue` (vaults over loopback `/kitapi/secret/*` with the person's kit key, `server/kitlink.ts`; "Asks you" per task through `TASKDESK_TASK` plus the session's `TASKDESK_TASK_KEY` (`mcpTokenFor`; on a shared server the unit's secret `TASKDESK_MCP_TOKEN`, `runas.ts` `splitEnv`) and a login grant of kind `secret`, `requestSecret` in `server/sitelogins.ts`). Never read a key file, the Keychain or `TASKDESK_SECRET_*` directly in new code: older stores are read only through `oldSecret` until `OLD_STORES_UNTIL` (2027-06-30), then removed.
- An "Asks you" read waits for the decision (`readSecretFor` with `wait`): a decision while it waits is that read's result and the agent gets no message (`loginWaited`, set by `waitForLogin`); a later one tells it to run the command again, never to call `login_fill` (`server/secretwait.test.ts`).
- The service process never calls its own `/kitapi` (`setLocalOnly(true)` at import of secrets.ts: deadlock otherwise).
- Listing never reads values (`exists`, `listItems`, `checkable` from the server): a read of an "Asks you" key would ask the person and note a use.
- Kit link: `TASKDESK_KIT_VAULT` in the kit's own store (never in the vaults, never listed, never moved), its hash in `<data>/kit-links.json`, checked (key and address) at once at every start. Only port 5270 hands it out (`linksAllowed`; `TASKDESK_KIT_LINK=on|off`). Kit API answers carry `kitapi: 1`; anything else (no answer, 404, an older Dreamshift) is "not linked". No kit call deletes a secret. `callLink`'s child sets `process.stdin.setEncoding('utf8')` so multi-byte UTF-8 split across pipe chunks never becomes `U+FFFD`.
- Old copies: never read for a key above "Fills at once", `replaced`, archived or `conflict` (the kit's guards, `vault-state.json`, kept while the service is down), and deleted (except a conflict's): `forgetOldCopy` in `secretmigrate.ts` (same user: `dropLocalCopy`; shared server: `taskdesk secret tidy`). No `TASKDESK_KIT_VAULT=off`.
- Own services (`OWN` in `kit/lib/secrets.mjs`, `OWN_SERVICES` on the server, incl. `taskdesk-claude-tokens`) never become secrets; `startSecretMoves` purges ones an earlier move put there. A Mac lists Keychain services from `secrets-meta.json`, not every app's items.
- The move (`secretmigrate.ts`): idempotent, per key, failed ones again at the next start; the server's copies first, another value for a name is a `conflict` note (needs the person), never silently kept; a key deleted in the vaults (archived) is never brought back from an old copy (`archivedSecretOf(person, service, name)`, mind the order). No exception lists.
- Secrets never reach the phones' vault payloads (`phoneVaultsOf`) or website `itemsOf`.
- Messenger tokens: `MESSENGER_KEYS` in `server/channels.ts`; `secret.json` keeps the rest.
- Tests: `server/secrets.test.ts`, `kit/test/vaultlink.test.mjs`; `server/modelready.test.ts` runs the apiKeyHelper through a real kit link.
- Tests never touch the system Keychain (#1883): `pnpm test` sets `TASKDESK_KIT_SECRETS=file` for the whole run, so keys in tests stay in the file store on a Mac too. Code that runs macOS's `security` must check it, as `kit/lib/secrets.mjs`, `server/tokenstore.ts` and the kit's move of old Keychain items do (`kit/lib/migrate.mjs`, which then leaves those items as they are; `kit/test/migrate.test.mjs` simulates macOS with a fake `security`). A test with a HOME of its own still has the Mac's login Keychain. Tests that reach a helper which does not check the file store keep that read out and put a fake `security` first on PATH that records calls, so an unexpected read fails the test instead of touching the Keychain: `server/localaccounts.test.ts` keeps the live-login read out of the list call (the fake CLI reports logged out) and asserts the fake `security` saw no calls; `server/keychainreads.test.ts` uses a fake that also simulates the item.
- UI: `web/Secrets.tsx` (G K; list logic `web/secretlist.ts`, tested), links back from Connectors and AI providers with `SecretLink` (`web/secretlink.tsx`). ⌘K "New key" calls `newSecret` (`web/secretlink.tsx`), the same pending hand-over as `openSecret`: the page loads on its first opening and takes it then (never a timed key press). The shared count is `GET /api/secrets/needs` (`needsOf`: the page's own needs, connectors, a total with a connector's missing key once); a key change and the move refresh the connectors' state first. A model provider's readiness check notes the key's check (`noteSecretCheck`): one result on both pages. Phones: a read-only pointer only.
- Card watches (`server/cardwatch.ts`, `secretSince` in `runner.ts` `watchDeps`): a card with `taskdesk secret set NAME` closes once `findSecret` lists the key with `updatedAt` after the card; list metadata only, never `readSecretFor`/`serverSecret` (no value read, no "Asks you" prompt, no use noted). Note `card-watch`.
- Check (`kit/lib/secretcheck.mjs`, `checkFor`; the server's Check in `server/secrets.ts` uses the same): a built-in check goes by the key's well-known prefix, and an `sk-` key counts as OpenAI's only in OpenAI's own shapes (`sk-proj-`, `sk-svcacct-`, `sk-admin-`, or `T3BlbkFJ` in it). DeepSeek, Moonshot and a LiteLLM proxy's keys start with `sk-` too: they get "no check known" (`ok: null`), never a request to OpenAI and never a refused mark, unless `secret-checks.json` names a check for them (#4728). Test `kit/test/secrets-logins.test.mjs`.
