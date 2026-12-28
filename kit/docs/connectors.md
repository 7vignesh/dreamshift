[← README](../README.md)

# Connectors

## Find and add

```bash
taskdesk search notion
```

```bash
taskdesk add granola
```

```bash
taskdesk add https://mcp.example.com/mcp --name example
```

`search` looks in three places, best first, and names where each hit comes from:

| Source | What |
|---|---|
| `dreamshift` | **Our setups** in [`connectors/`](../connectors), kept only where we add something a registry entry cannot say: a sign-in Dreamshift does itself (Google, Microsoft, the GitHub App), the key page and steps (Slack, HubSpot, Linear), the steps for an own OAuth app (Asana, Box, Zoom …), a server that drives this computer, or clearly more than the registry has ([connectors/README.md](../connectors/README.md)) |
| `team` | **Team files and team registries** (below): your own, your server's, your team profile's |
| `registry` | The **official MCP Registry**. A name like `com.notion/…` is only accepted from whoever controls notion.com, `io.github.github/…` only from the GitHub org "github" |

The next column says how it connects: `setup` (ours or a team file), `local` (a package that runs on this computer), `key` or `login` (a remote server). A service never shows up twice: a registry entry that is the same server as a setup (same address or package) is left out. `--all` lists every hit. Nothing is labelled tested or verified: the source says where it comes from, the rest is yours to judge.

Every connector is an MCP **server.json** ([official schema](https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json), the full contract in [docs/connectors-catalog.md](../../docs/connectors-catalog.md)), wherever it comes from, read by one reader (`fromRegistry` in `lib/manifest.mjs`): who publishes it (its namespace), how it runs (`remotes` or `packages`), how it signs in and the values it needs. What the standard cannot say (category, sign-in kind, key labels and pages, several accounts) goes under `_meta["dev.dreamshift/connector"]`, read only from our setups and team files. `taskdesk catalog --json` lists the setups and team entries with the names each is connected as.

### Team connectors

A server.json of your own goes into `~/.config/taskdesk/connectors.d/<name>.json`; a server's for everyone into the folder `TASKDESK_TEAM_CONNECTORS_DIR` names; a team profile's into its `connectors/` folder. `taskdesk add <file-or-https-url>` adds one file directly. A team file may not use the `dev.dreamshift` namespace, `thisMachine` or an `account` sign-in; `taskdesk doctor` names the files it refused. A team file named like a registry entry replaces that entry.

A team that runs its own MCP Registry (any server with the registry's `/v0.1/servers` API) adds it once:

```bash
taskdesk sources add https://registry.example.com
```

`taskdesk sources list` and `taskdesk sources remove <url>` manage them; their entries are `team` in search and in Dreamshift's catalog.

### Values and plans

A server that needs a value that is not a key (a tenant, a region) takes it with `--var`, once per value:

```bash
taskdesk add example --var TENANT=acme
```

`taskdesk add <id> --plan --json` changes nothing and says what the connector will need: `{ name, kind, keys, vars, missing: { keys, vars } }`. Dreamshift's Connect form is built from it. `--json` on a real `add` never prompts and answers `{ name, kind, waitsFor }`.

When you add a remote server, taskdesk reads its public OAuth metadata and tells you which login it needs:

- **browser login:** run `/mcp` in Claude Code, pick the server, Authenticate. The login is stored on this Mac, not in the claude.ai account.
- **needs an OAuth app of your own:** the service doesn't let apps register themselves (Slack, HubSpot, GitHub, DocuSign). Use the built-in connector if there is one, or see [Own OAuth app](#own-oauth-app).
  GitHub is one login for everything: `taskdesk github login` signs in through Dreamshift's GitHub App, limited to the repositories you pick, for git, `gh` and the connector alike. The login adds the connector `github` (GitHub's own MCP server, `Authorization: Bearer ${GITHUB_APP_TOKEN}`): `GITHUB_APP_TOKEN` is not a stored key but the app's current token, read from `github-app.json` at every call and renewed by Dreamshift every 30 minutes. One per person, across all your organizations: it removes any other connector to GitHub's MCP server and the keys only those used (a personal access token reaches every repository). Your own GitHub App instead of Dreamshift's: `taskdesk github app set --slug <slug> --client-id <Iv23…>` (or Settings › Connectors › GitHub; changing it signs you out, then sign in again), [docs/github-app.md](../../docs/github-app.md).
- **needs a client metadata document:** the service registers no apps and has no console to create one (ElevenLabs). Publish a small JSON file at a public https address and pass it as the client id: see [Client metadata document](#client-metadata-document).
- **key:** `add` asks for it with hidden input and stores it in your vaults (Settings › Passwords and keys › Keys, [docs/secrets.md](../../docs/secrets.md)); without Dreamshift running, in the kit's own store (the Keychain on a Mac).

Local packages from the registry declare the keys they need; `add` asks for exactly those.

Any other MCP server URL works too.

## Several accounts of one service

A personal Microsoft mailbox (outlook.com, live.de, hotmail) works the same way: `taskdesk add ms365 --account private --email <your-address>`, then `taskdesk login ms365-private` (a device code: open the link, enter the code, sign in). On a Dreamshift Cloud server the connector signs in with Dreamshift's own Entra app (docs/cloud-clients.md, saved into the connector as `MS365_MCP_CLIENT_ID` at its first sign-in); elsewhere with the package's own app, or yours when you set `MS365_MCP_CLIENT_ID`. A work tenant with security defaults may block the device code sign-in (Entra error 530035) for any app.

`--account` works for every connector, not just Google: a second Slack workspace, another Linear team, a client's Notion.

```bash
taskdesk add linear --account acme
```

This adds `linear-acme` next to `linear`. In Dreamshift: Settings › Connectors, the connected service's **Add account** in Connect a service, then a short name (web, desktop and phone apps alike). To give the first one a matching name, so they sort together: **Rename** on its row in Settings › Connectors, or `taskdesk rename linear --account work` (`linear-work`; the login, its keys and a `max-age` limit stay; a sign-in sealed at "Asks you" stays sealed). A service connected already takes another account only with a name of its own: `taskdesk add linear` refuses while `linear-work` is connected and `linear` is not (the same rule for every connector). Connectors with a key ask for their own one, stored as `LINEAR_API_KEY_ACME`; OAuth connectors get their own login under `/mcp`.

## Manage

```bash
taskdesk list
```

```bash
taskdesk remove granola
```

```bash
taskdesk secret set NOTION_TOKEN
```

```bash
taskdesk apply
```

After setting a key, `apply` connects everything that was waiting for it. Your choices live in `~/.config/taskdesk/connectors.json`. Keys never go into a file:

- HTTP servers get them through Claude Code's `headersHelper` (`taskdesk headers <name>`) each time they connect.
- Local servers are started by `taskdesk run <name>` with the keys in their environment.
- On a Dreamshift server, `taskdesk headers <name> --gateway` prints the person's gateway key instead, for any kind of connector: the server uses it when it points a session at the gateway itself (a folder limit, a fresh scheduled run).

## Levels

A connector has a level, the same three words as passwords and secrets (docs/passwords.md):

| Level | What it means | Which connectors |
| --- | --- | --- |
| Fills at once | Agents use it without asking you (the default). | Every connector. |
| Asks you | Each chat asks you on one of your devices first (Face ID or Touch ID), read only or with writing; the approval holds for that chat only. Its sign-in is sealed to your devices. | Every connector, on a shared Dreamshift server, once your phone app or computer is set up for Passwords. |
| Never for agents | Turned off for agents: no session gets it, the gateway refuses its calls. | Every connector. |

```bash
taskdesk level slack never     # off for agents
taskdesk level slack approval  # asks you first, per chat
taskdesk level slack free      # back on (the default)
taskdesk level slack         # prints its level
```

`level never` is kept in `connectors.json` (`"level": "never"`): the connector leaves Claude Code's `~/.claude.json`, `taskdesk list` shows it as off, and the gateway leaves it out of its list and answers every call with an error. In Dreamshift, Settings › Connectors sets it per row (the level next to the access); a phone-held account (below) keeps its level with its account on the server, not with the kit. Only the person sets a level in Dreamshift, never an agent. `taskdesk add` of a connector that exists under that name keeps its level (and a sign-in sealed to the person's devices while the program or address and the account stay the same); only `taskdesk level` (or Dreamshift › Connectors) changes it.

`level approval` ("Asks you") is kept the same way (`"level": "approval"`) for every connector: a key connector, a browser sign-in, a Google or Microsoft account the kit signs in, or GitHub. The connector leaves `~/.claude.json` too, and the gateway leaves it out of its `/connectors` list. Without an approval it answers only `initialize`, `ping` and `tools/list` (the tool names, no data) and refuses every other call with the reason. Dreamshift gives each chat the connector through its own approval endpoint (`/vaultmcp/<task>/<connector>`): the tool list is free, and each call needs that chat's approval on the phone, read only for tools marked `readOnlyHint`, with writing for the others. The call waits 45 s; the agent can also ask ahead (`protected_access`). An approval holds for that chat for the approved minutes (30 by default, 5 to 60), ends with the chat, and is gone on a restart or when the level changes. Its calls then reach the gateway with the approval's headers and run with the key or sign-in the kit keeps: nothing is minted at the provider, the credential never leaves the server. A Bot reaches the connectors at "Asks you" of its manager and team the same way (a connector at "Fills at once" stays its owner's own), and each approval goes to the phone of the person whose connector it is.

Limits: "Asks you" needs a shared server (the approval path runs there; on a computer for one person, and for a chat on the Mac or an SSH place, the connector is simply not there). Like "Never", it keeps the connector out of a session, not out of a shell running as the same person: the kit's store and the gateway key are that person's, and the gateway checks only that approval headers are there (Dreamshift's `/gateway/` route drops them from outside clients). GitHub's level covers the GitHub connector only: `gh` and git on the server keep using the same GitHub App sign-in. The name must be 2 to 40 lowercase letters, digits or dashes.

**Where the sign-ins live.** At "Fills at once" a connector's key or sign-in is on the server (or this computer), in the kit's store. At "Asks you" Dreamshift seals it to the person's devices (`server/connseal.ts`, `lib/credseal.mjs`): `taskdesk cred export <name>` prints the sign-in (gateway-logins.json entry, Google or Microsoft token files, and its `mint` part: the token endpoint, client id and secret and refresh token, `mintOf`) for Dreamshift, which stores it in the vault "Connector sign-ins" at "Never" (only the person's devices hold its key); `taskdesk cred drop <name> --hash <h>` then deletes the clear copies (only while they are what was sealed) and marks the connector `"sealed"` once nothing is left in the clear (a connector with keys only is marked right away); `taskdesk cred import <name>` (stdin) writes it back when the person takes it to "Fills at once" after an approval on a device. Its own keys follow it to "Asks you" unless a connector that does not ask uses them too; API keys have nothing shorter to hand over, so a device releases them as before. Without an approval the gateway answers `initialize` and `tools/list` from the answers it kept before sealing. With one, the approving device opens the sign-in, refreshes it at the provider itself (`electron/connmint.cjs`; a rotated refresh token is sealed again on the device, in the `mint` part only: `cred import` writes it into the sign-in's files, replacing just the token the mint was made from) and Dreamshift hands the gateway only the access token it minted (`POST /u/<person>/grant`, loopback; `-32050` asks for it again after a gateway restart): a remote connector uses it in memory, a local one gets its own server with an access-token-only credential in the approval's folder on tmpfs (`grantEnv`: `MS365_MCP_OAUTH_TOKEN`, a Google token file without a refresh token). When the token ends within 2 minutes the gateway answers `-32051` and Dreamshift asks the device that approved for a new one; no answer ends the approval. The gateway never refreshes a sealed sign-in and refuses a credential without a minted token ("Update the Dreamshift app"). The bundle names what it was sealed for (`def`: a remote connector's URL, a local one's command and arguments without version pins); the gateway refuses it for a connector changed since. Setting the level in a terminal (`level free`), renaming or removing the connector makes Dreamshift forget its seal at the next read: it then needs a new sign-in. A new sign-in at "Asks you" is in the clear until Dreamshift's next read of the person's connectors seals it; until then it is used as usual. `level free` drops the `sealed` mark (docs/security-model.md "Connector sign-ins: the device mints the access token").

**Phone-held accounts (until 2027-06-30).** Earlier, a Google or Microsoft account could be added in the phone app with its sign-in on the phone (code name `protected`). Nothing adds new ones now. Existing ones keep working until 2027-06-30 (`PHONE_ACCOUNTS_UNTIL` in `server/vault.ts` and `kit/lib/protected.mjs`) and show in Connectors with "Sign in again on the server". That button runs `taskdesk protect move <name>`, which makes the kit's own `google` or `ms365` connector under the same name and address at "Asks you". The phone-held account is then gone, and the person signs in on the server: Google in the server browser, Microsoft with a device code the server gets and every app shows (web, desktop and phone apps; `GET /api/logins/device/<id>`, `server/msdevice.ts`). `TASKDESK_VAULT_GOOGLE_CLIENT_ID` and `TASKDESK_VAULT_MICROSOFT_CLIENT_ID` only serve these accounts and go with them.


## Setups with a key

| Connector | Key | Where to get it |
|---|---|---|
| `linear` | `LINEAR_API_KEY` | Linear → Settings → Security & access → Personal API keys. Runs on Linear's own server, with the key instead of the browser login |
| `slack` | `SLACK_USER_TOKEN` | api.slack.com/apps → Create New App → **From a manifest** → paste [`assets/slack-app-manifest.json`](../assets/slack-app-manifest.json) → Install to Workspace → copy the User OAuth Token (`xoxp-…`). One app per workspace; more workspaces with `--account`. Details: [Slack](#slack) |
| `google` | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` (not needed on Dreamshift Cloud) | see [Google](#google) |
| `hubspot` | `HUBSPOT_PRIVATE_APP_TOKEN` | HubSpot → Settings → Integrations → **Service keys** (they replace private apps). Scopes: see [HubSpot](#hubspot) |
| `calcom` | `CAL_API_KEY` | cal.com → Settings → Developer → API Keys |
| `qonto` | none | Qonto's own server with a browser login; one connector per Qonto organisation (`--account`) |

Each key is created by you, in your own account at that service. Don't share keys between people.

Our setups' packages are pinned to an exact version (`slack-mcp-server@1.3.0`, `@hubspot/mcp-server@0.4.0`, `@calcom/cal-mcp@0.0.6`), so a broken or tampered release never reaches anyone by itself. To update one: raise the package's `version` in its file in `connectors/`, try it, merge it to master; every Mac gets it within about 10 minutes ([Same setup on every Mac](same-setup.md)).

### Slack

The manifest asks for every user scope Claude could need: read and write in channels, private channels, DMs and group DMs (also starting new DMs), search, reactions, files, pins, bookmarks, saved items, reminders, canvases, lists, user groups, profiles, emoji and DND status. Claude acts as you and sees only what you can see.

The server ([slack-mcp-server](https://github.com/korotovsky/slack-mcp-server)) has all its write tools switched on: posting, reactions, reading file contents and marking as read. For what it has no tool for (uploading a file, a reminder, a canvas), Claude can call the Slack API with the same key.

**App icon:** Slack can't take the icon from the manifest. Under **Basic Information** → **Display Information** → **App icon**, upload [`assets/slack-app-icon.png`](../assets/slack-app-icon.png), then Save Changes.

**Already have the app?** api.slack.com/apps → your app → **App Manifest** → paste the current manifest → Save → **Reinstall to Workspace**. The token usually stays the same; if Slack shows a new one, store it again with `taskdesk secret set`.

### HubSpot

`@hubspot/mcp-server` covers the whole CRM: search, read, create and update any object, associations, notes, tasks, calls and meetings, properties, schemas and workflows. What it may touch is decided by the service key's scopes. In the scope picker, add these (read **and** write wherever both exist):

- CRM objects: `crm.objects.contacts`, `crm.objects.companies`, `crm.objects.deals`, `crm.objects.line_items`, `crm.objects.quotes`, `crm.objects.products`, `crm.objects.leads`, `crm.objects.custom`, `crm.objects.owners`, `crm.objects.users`, `crm.objects.goals`, `tickets`, `e-commerce`
- Schemas and lists: `crm.schemas.contacts`, `crm.schemas.companies`, `crm.schemas.deals`, `crm.schemas.line_items`, `crm.schemas.quotes`, `crm.schemas.custom`, `crm.lists`
- Everything else the server uses: `automation` (workflows), `forms`, `files`, `sales-email-read` (email bodies on the timeline), `timeline`

The *sensitive* and *highly sensitive* variants only unlock properties marked as sensitive (health or financial data); add them only if you keep such data in HubSpot.

**Already have the key?** Edit it, add the scopes and save. If HubSpot shows a new key, store it again with `taskdesk secret set`.

### Google

One local server (`workspace-mcp`) covers Gmail, Calendar, Drive, Docs, Sheets and Slides, for as many Google accounts as you like. It needs `uv` (`brew install uv`) and, for now, one OAuth client per team (below).

**Dreamshift Cloud has its own client; a self-hosted install uses one of its own.** Google's API terms ([developers.google.com/terms](https://developers.google.com/terms), 4(b)(1)) say a developer's OAuth credentials identify that developer's API client, must not be used by other API clients and may not be embedded in open source projects. So Dreamshift's own clients (a Desktop client for this connector) are not in this repository: only Dreamshift Cloud servers have them, as the operator's file `/etc/taskdesk/oauth/google.json` ([docs/cloud-clients.md](../../docs/cloud-clients.md); `TASKDESK_GOOGLE_CLIENT=off` turns it off). Every other install makes its own client, as below; the person's own client always wins.

**What it may reach on Dreamshift Cloud.** Google verifies an app for a fixed list of scopes, and the sign-in must ask for exactly that list. With Dreamshift Cloud's client the connector asks for the scopes in the operator file's `desktop.scopes` (default: Calendar only) plus your email address, and offers only the tools those scopes run (`kit/lib/google-scopes.py` starts workspace-mcp with them; `cloudScopes` in `kit/lib/googleclient.mjs`). Today that is Calendar; Drive and Gmail (read, organize, drafts and send) follow once Google approves them. Docs, Sheets, Slides, Forms, Contacts, Tasks, Chat, Apps Script and Gmail settings (filters) are not part of Dreamshift Cloud's app: Drive still reads and exports Docs and Sheets files and imports files into them. Your own client (below) keeps every service.

**How Dreamshift's Connect does it** (Settings › Connectors › Connect a service › Google Workspace, on the web and in the phone apps; the brief is `connectPrompt` in `server/connectprompt.ts`, `GET /api/connectors/prompt?id=google`). A chat asks which Google account, then takes the first way that needs no new Google Cloud project:

1. **A client that is already here:** `taskdesk secret list --all` names `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` (someone of the team made one), or a Dreamshift Cloud server's `/etc/taskdesk/oauth/google.json`. Then only `taskdesk add google --account …` and the sign-in.
2. **Claude's own Gmail, Google Calendar and Google Drive connectors** (claude.ai › Settings › Connectors), offered only on a person's own computer whose Claude Code is signed in with their claude.ai login. They reach only Claude sessions (not Codex, Antigravity or other models) and have fewer tools (no archive, labels or filters in Gmail). A shared server's Claude accounts are long-lived setup tokens everyone shares, which carry no one's claude.ai connectors, so a server never offers them.
3. **Only when none fits:** a card that says why a Google Cloud project is needed (Google gives no OAuth client without one) and what it takes (below, about 10 minutes, once per team). The chat makes the project only after a yes on that card.

It runs with the full tool set (`--tool-tier complete`), so Claude can do what you do in Gmail: archive, label, mark read, draft, read threads and attachments, manage filters. The same goes for Calendar, Drive and the rest.

**Your own client.** Store `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` and the kit uses them, never half of each (`kit/lib/googleclient.mjs`). `TASKDESK_GOOGLE_CLIENT=off` turns Dreamshift's clients off altogether.

**Make your own client (once, by an admin; today the way for everyone):**

1. Go to console.cloud.google.com and create a project, e.g. "Dreamshift".
2. Enable these APIs: Gmail, Google Calendar, Google Drive, Google Docs, Google Sheets, Google Slides, Apps Script (without it every Apps Script tool gets a 403).
3. Under Google Auth Platform:
   - **Branding:** app name, support email, home page and privacy policy link; the privacy link's domain goes under Authorized domains. Don't upload a logo: an external app with a logo needs Google's verification first.
   - **Audience:** External, then **Publish app**. While it says "Testing", Google expires every login after 7 days.
4. Under Clients, create a client of type **Desktop app**, tick "AI-powered agent", and download the JSON.

**Everyone on the team** then imports that file and applies:

```bash
taskdesk secret import ~/Downloads/client_secret_….json
```

```bash
taskdesk apply
```

Keep the file in a password manager and delete it from Downloads.


**One connector per Google account.** Give each account a short name and its address:

```bash
taskdesk add google --account work --email you@example.com
```

```bash
taskdesk add google --account private --email <your-address>
```

That makes `google-work` and `google-private`, each pinned to its address, so Claude always knows which mailbox or calendar it is using. Log each one in right away (or let Claude ask on first use):

```bash
taskdesk login google-work
```

While the client is not verified by Google, the login shows a warning once: click **Advanced**, then **Go to Dreamshift**. The tokens stay in `~/.config/taskdesk/google`. Up to 100 people can use one unverified client.

**Signed in for at most N days.** `taskdesk max-age google-work 7` keeps an account signed in for 7 days at a time (`off` removes the limit; `--signed-in-at <time>` sets when the last sign-in was). The kit notes each browser sign-in of `taskdesk login` in `~/.config/taskdesk/signins.json` (the token file's date is no use: the server rewrites it at every token refresh). After N days it deletes the token file (never a revoke at Google: the same OAuth project may hold other sign-ins of the person, and a revoke would end those too), the gateway stops the running server, and `gateway status --json` says `signedIn: false` with `signedInAt` and `expiresAt` (every Google account row has `loginable: true`). A token without a noted sign-in (copied by `export-to`) starts its clock when the kit first sees it. Dreamshift then tells the person (notice, push, WhatsApp) and its Connectors page signs in again: it runs `taskdesk login <name> --fresh` and clicks through Google's pages in the person's server browser. `--fresh` signs in through the browser although the token still works; the old token comes back when the new sign-in does not finish.

### Own OAuth app

Some vendors (Asana, Box, Zoom, MongoDB, PagerDuty, DocuSign) only accept OAuth apps registered with them. Create an app in their developer console with the redirect URL of your sign-in (on a Dreamshift server: the one its Connectors page shows, `GET /api/logins/redirect?name=<connector>`; with the Dreamshift network that is the server's own sign-in address `https://<network name>:8444/oauth/cb/<your person id>/<connector name>`, else `https://<server>/oauth/cb/<your person id>/<connector name>`; on your own computer: `http://localhost:8765/callback`), keep its client secret in the key store, then add the connector with the app's id:

```bash
taskdesk secret set ZOOM_OAUTH_CLIENT_SECRET
taskdesk add https://mcp.zoom.us/mcp/meeting/streamable --name zoom --client-id YOUR_ID --client-secret-key ZOOM_OAUTH_CLIENT_SECRET
```

The gateway then signs in with that app instead of registering one. In Dreamshift, Connect on such a service starts a chat that does all of this for you.

The redirect changes once when a server gets its own sign-in address (the Dreamshift network's public name on port 8444, docs/mesh.md "Sign-ins", replaces the public name it used before): add the new address to the app (keep the old one: the desktop app still uses the public name, or its own loopback listener, when it offers one), or the provider refuses the next sign-in from a phone or browser with a redirect mismatch. A client the gateway registered by itself needs nothing: it keeps one client per redirect and registers a new one for the new address.

### Client metadata document

Some services (ElevenLabs) let no app register and have no developer console, but take a client metadata document instead (CIMD: their OAuth metadata says `client_id_metadata_document_supported: true`). The client id is then the https address of a small JSON file that names your sign-in's redirect. The service fetches that file itself, so it must be public (GitHub Pages works; the server's name on the Dreamshift network does not):

```json
{
  "client_id": "https://you.github.io/taskdesk-oauth/elevenlabs.json",
  "client_name": "Dreamshift",
  "redirect_uris": ["https://<network name>:8444/oauth/cb/<your person id>/elevenlabs", "http://localhost:53682/callback"],
  "grant_types": ["authorization_code", "refresh_token"],
  "response_types": ["code"],
  "token_endpoint_auth_method": "none"
}
```

`client_id` is the file's own address; the redirects are the server's sign-in (the one the Connectors page shows: on a server with the Dreamshift network its own sign-in address on port 8444, else its public name: only the browser goes there; when the server's address changes, list the new one too) and `taskdesk gateway login` on your own computer. Then add the connector with that address as its client id (no secret):

```bash
taskdesk add https://api.us.elevenlabs.io/v1/mcp --name elevenlabs --client-id https://you.github.io/taskdesk-oauth/elevenlabs.json
```

Without it, the sign-in stops with "the service takes a client metadata document (CIMD)" and names the redirect the file must list.

On a server with the Dreamshift network the document is served by the server itself, at `https://<network name>:<signin port>/oauth/client-metadata/<person>/<connector>.json`: the client id is that address, and its only redirect is that person's sign-in address on the server. A sign-in that comes back there uses it automatically, with no `--client-id` needed. A server without a public https address — and the desktop app's own loopback listener, whose port changes on every start — keeps using dynamic client registration, or an explicit `--client-id` when the service allows no registration.

## Plugins that bring their own connector

Some Claude Code plugins come with an MCP server of their own: the Vercel plugin, for example, adds `plugin:vercel:vercel` (https://mcp.vercel.com). If one of your connectors already covers that service (`vercel-acme`), the plugin's copy only asks for a second login in every session. So `apply`, `setup`, `add`, `remove` and the server side of `export-to` switch such a plugin server off: they list it under `deniedMcpServers` in `~/.claude/settings.json`. The plugin's skills and agents keep working, and the entry survives plugin updates and reinstalls. A plugin server counts as covered when its URL has the same host as one of your connectors, or when its name (or the plugin's name) is the service of a connector (`vercel` for `vercel` or `vercel-<account>`). Without such a connector nothing changes. When the connector goes, the plugin server comes back. The kit keeps track of the names it added in `plugin-mcp-denied.json` and leaves your own entries alone. To keep a plugin's server on anyway, add `"keepPluginServers": ["plugin:vercel:vercel"]` to `~/.config/taskdesk/config.json`.

## Strict mode

While you move over, the claude.ai connectors of the account you're logged in to stay visible in Claude Code next to yours. Once your keys are set, switch them off so nothing account-bound is left:

```bash
taskdesk setup --strict
```

This turns off every claude.ai connector of the account except Anthropic's own: **Claude Docs, Meetings and Claude Data** stay, because nothing on your Mac replaces them, so old docs stay readable and editable. taskdesk lists them by name under `deniedMcpServers` in `~/.claude/settings.json`; the background job adds connectors that show up in the account later (once a day, and after `taskdesk switch`). Your own entries in that list are left alone.

**Desktop app (Code tab): one more step.** The desktop app loads the account's connectors itself and ignores `deniedMcpServers`, so in a desktop session they would still show up next to yours. Switch them off once per Claude account: in any Code session, open the **+** menu → **Connectors** and turn off everything except Claude Docs, Meetings and Claude Data (or ask Claude: "turn off all claude.ai connectors except Claude Docs, Meetings and Claude Data"). That choice is the default for every new session of that account. Repeat it after logging in to a new account.

To switch off Anthropic's own too:

```bash
taskdesk setup --strict=all
```

To undo it:

```bash
taskdesk setup --no-strict
```
