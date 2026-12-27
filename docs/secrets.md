# Secrets

Settings › Passwords and keys › Keys holds what programs and agents use: API keys, tokens, OAuth client ids and secrets, model-provider keys, messenger bot tokens and mail app passwords. Settings › Passwords and keys holds what a person types into websites. Both live in the same vaults of Dreamshift's own password manager ([passwords.md](passwords.md)), on the person's own server or computer. Nothing goes through a central Dreamshift service.

## What a secret is

A vault item of kind `secret` (`server/pwstore.ts`): a name for scripts (`LINEAR_API_KEY`, the names `taskdesk secret` always had), a service (`taskdesk` for the kit's own keys; another one for Keychain-style keys such as a deploy token), a sealed `value` (max 64 KB), its history and an optional title. Next to the item, never sealed and never a value: its last check (`ok`, when, a short reason), its last use (when, by what, which chat) and where it came from in the move (`keychain`, `kit`, `server`).

Secrets go into the person's vaults named after their level:

| Level | Vault | Who opens a value |
| --- | --- | --- |
| Fills at once | Keys | Dreamshift itself and every program of the person, at once |
| Asks you | Keys (asks you) | a chat, after the person approves on their phone or computer (Face ID, Touch ID); per chat, until it ends |
| Never for agents | Keys (never for agents) | only the person, on their phone or computer |

The levels are the same as for passwords. A secret moves to "Asks you" or "Never" only once the person has a device (the phone app or this computer, Settings › Passwords and keys › Your devices): only those can open such a vault. A vault that none of the person's devices opens any more (its phone was replaced) takes no more keys: the next one, or a new value for a key in it, goes into a new vault, like "Keys (asks you) 2" (the old value stays in the old vault's archive). A secret comes back to "Fills at once" from there. Dreamshift itself (model providers, voice, messengers) uses only "Fills at once" keys; the Secrets page says so on a key it uses at another level.

A connector at "Asks you" takes its own keys along (a key a connector at "Fills at once" uses too stays where it is), and its sign-in is kept in the same vault as an item of the service `taskdesk-connector` (`server/connseal.ts`): no program or agent reads, lists, sets or deletes those, and Settings › Passwords and keys › Keys does not list them. Only Dreamshift itself makes one: an item saved through the Passwords API (`POST /api/passwords/item`) is refused with that service, with one of Dreamshift's own services or with one of the kit's own key names, like `taskdesk secret set` (`reservedSecret` in `server/pwstore.ts`). Taking the connector back to "Fills at once" brings its keys back too, after the approval on a device (kit/docs/connectors.md "Levels").

Secrets never go to the phones' website vault payloads (`phoneVaultsOf`) and never into AutoFill.

## The page

Settings › Passwords and keys › Keys (G K, `web/Secrets.tsx`, list logic in `web/secretlist.ts`) is a list sorted by what needs the
person: "Needs you" (no value yet, a failed check, a level Dreamshift itself cannot read), "In use" (something uses it),
"Agents and scripts" (only scripts and agents). Filter with / or f, move with j/k, N for a new secret. The open
secret's detail sits beside the list on a wide screen and under its row on a narrow one: the value masked (Show and
Copy only at "Fills at once", V), the level, "Used by" (each a link to its page), the check (C), the last use, the
name for scripts with the command that reads it, Replace (R) and Delete (two clicks).

Other pages link back with `SecretLink` (`web/secretlink.tsx`): each key connector on Connectors names its key and
level ("Key LINEAR_API_KEY ›"), each AI-models provider card with a key names it, and a model provider's own readiness
check (OpenRouter) is kept as the key's check (`noteSecretCheck`), so both pages say the same.

Connectors (`web/Logins.tsx`) lists by state: Needs you (with the one fix in the row, "Add key" for a missing key),
Connected, then the catalog to add one. Each row shows the connector's own level (kit/docs/connectors.md "Levels"; L opens it, 1 2 3 pick one); a
key connector's key names its level only when it is not "Fills at once" ("Key: Asks you"). A failed key no connector uses needs the person on Secrets, not
there.

One count for the sidebar notice and the settings badges (`GET /api/secrets/needs`): `secrets` is the Secrets page's
own "Needs you", `connectors` the broken connectors, `total` both with a connector's missing key counted once. A key
change and the move read the connectors' state again first (`refreshLogins`), so the count follows at once. The
phones show a pointer to Settings › Passwords and keys › Keys on their Passwords page (read only).

The phone apps have the same Keys page as the web, Show and Copy included: a key that fills at once shows its value
inline with Hide, and Copy puts it on the clipboard marked sensitive, cleared after 60 s. Each Show and Copy asks for
face, fingerprint or the device code right before the call (iPhone: LocalAuthentication; Android: `secure/Keys.kt`
`Auth.confirm`). A key at another level opens only on a device that holds its vault, as on the web.

## One way to read a key

Every reader goes through one function, which knows the levels:

- In the service: `serverSecret(person, name)` (`server/secrets.ts`): model providers (`providers.ts` `readKey`/`readKeyFor`), voice, messenger bot tokens (`channels.ts`), the Secrets page's check. Only "Fills at once".
- In the kit (`kit/lib/secrets.mjs`): `taskdesk secret get/set/rm/list/check`, `taskdesk headers`, `taskdesk run`, the connector gateway and the providers' `apiKeyHelper` (`taskdesk secret get NAME`). The kit asks the service over loopback (`/kitapi/secret/*`, `server/kitlink.ts`), with the person's own kit key. "Asks you" goes along with the session's `TASKDESK_TASK` and `TASKDESK_TASK_KEY` (the chat's own key, the same one its MCP calls carry, `server/authz.ts` `mcpTokenFor`; a chat's id alone is not enough; on a shared server it reaches the session as the unit's secret `TASKDESK_MCP_TOKEN`, never argv) and waits for the approval (about 40 s); without them it is refused with the reason, and so is "Never for agents".

The kit's link (`TASKDESK_KIT_VAULT` in its own store: the Keychain on a Mac, `secrets.json` elsewhere) holds the service's loopback address and the person's key; the service keeps only the key's hash (`<data>/kit-links.json`). The service checks it at once at every start (key and address; `taskdesk secret link --hash` prints both) and writes a new one when either differs: on a computer into its own user's store, on a shared server through each person's kit (`taskdesk secret link --stdin`), never as root into their files. Only the service on the default port (5270) hands out links, so a second instance cannot take the kit over; `TASKDESK_KIT_LINK=on|off` overrides (a real install on another port sets `on`).

Every kit API answer carries `kitapi: 1`. Without a link, while the service does not answer, or when something else answers (an older Dreamshift after a rollback, a 404): the kit counts as not linked and reads its own store, within the guards below. Storing a key then fails with the reason ("Dreamshift does not answer at …, so the key was not stored"), so no copy appears that the vaults do not know. The kit's own entries (the link, `TASKDESK_KIT_GATEWAY_TOKEN`, the GitHub App token) always stay in its store. There is no switch to skip the vaults.

### Old copies

An old copy in the kit's store is read only for a key the vaults keep at "Fills at once" with the value it had at the move. When a key goes to "Asks you" or "Never", gets a new value, or is deleted, its old copy goes: on a computer or a one-person server the service deletes it at once (same user; only a service that linked the kit), on a shared server the person's kit does (`taskdesk secret tidy`, which the service runs), and the kit itself on every list answer. The list says why for each such key (`level`, `replaced`, archived, `conflict`); the kit keeps that in `~/.config/taskdesk/vault-state.json` (no values) and never reads the old copy of those names, also while the service does not answer. A conflict's copy stays until the person picks a value.

## The move

One time, by itself, at the service's start (`server/secretmigrate.ts`), for each person:

1. The kit's store: on a Mac the Keychain items of service `taskdesk` and of every other service the kit stored keys under (`--service`, named in `secrets-meta.json`), `secrets.json` elsewhere. Never the kit's and the app's own services (accounts, backups, Chrome, the vaults' keys, `taskdesk-claude-tokens`); items of those an earlier version moved are removed from the vaults at the start.
2. On a shared server, the provider keys kept per person (`providers/<person>/`). On a one-person server, the keys of its env file (`TASKDESK_SECRET_<NAME>`).
3. Messenger bot tokens move when they are first read (`MESSENGER_TELEGRAM_TOKEN`, `MESSENGER_DISCORD_TOKEN`, `MESSENGER_SLACK_BOT_TOKEN`, `MESSENGER_SLACK_APP_TOKEN`, `MESSENGER_EMAIL_PASSWORD`).

Every key keeps its name and goes to "Fills at once" (agents used all of them at once before). The server's own copies go in first (provider key files, the env file), so for a provider key in two places the one Dreamshift used wins. The move is safe to run again: a key the vaults have keeps its value there; when an older store holds another value for it, the secret gets a note (`conflict`, it shows as needing the person in Settings › Passwords and keys › Keys) and a new value settles it. A key deleted there stays deleted. One key that fails never stops the others, and the next start tries again (`<data>/secrets-migration.json`). There are no lists of exceptions.

Otherwise the old copies stay, read only (see "Old copies"), and a key not in the vaults is still read from them until `OLD_STORES_UNTIL` (2027-06-30, `server/secrets.ts`). A later release removes them.

## Agents

- `taskdesk secret set NAME` (or the app's `POST /api/secrets/set`) stores a key at "Fills at once"; an existing key keeps its level.
- `taskdesk secret get NAME` reads it at its level; exit code 3 and the reason when the level refuses.
- `taskdesk secret list --json` lists names, levels and checks, never a value, and reads no value (no approval is asked for a list).
- Delete, another level and reveal are the person's own clicks. `taskdesk secret rm` deletes only a copy on this computer; the kit API has no delete.

## API

| Call | What |
| --- | --- |
| `GET /api/secrets` | every secret of the person (never a value) with level, check, last use, "Used by", plus connector keys not stored yet (`missing`) |
| `GET /api/secrets/needs` | the shared count of what needs the person |
| `POST /api/secrets/set` | `{ name, service?, value, title?, level? }` |
| `POST /api/secrets/delete` | into its vault's archive |
| `POST /api/secrets/level` | `{ name, service?, level }`, out of "Fills at once" |
| `POST /api/secrets/reveal` | a "Fills at once" value; the person only, never from the server itself on a shared server; the phone apps too (the phone listener lets it through, never keeps its answer for a repeat, and the app asks for face, fingerprint or the device code first) |
| `POST /api/secrets/check` | one cheap request with a key of a known service (Stripe, GitHub, Linear, Slack, Resend, OpenRouter, OpenAI, HubSpot, Cal.com, Telnyx) |
| `POST /api/secrets/title` | `{ name, service?, title }` |

"Used by" is computed, never stored (`server/secretusage.ts`): connectors (their keys), model providers (`providers.json` `key`), voice (the cloud service picked), messengers and agents' own keys (`AGENT_<AGENT>_<VAR>`).

## Tests

`web/secretlist.test.ts` (the list's parts, order and filter), `server/secrets.test.ts` (storage, sealing, levels and approvals, the kit API, the move: idempotent and partly failing, messengers, "Used by", the date) and `kit/test/vaultlink.test.mjs` (the kit's reading paths: vault first, the old copy, deleted keys, refusals, Dreamshift not answering, the link, old copies after a level change, a new value or a delete while the service is down, a Mac's other services with a fake Keychain).
