# One connector catalog

Status: spec for 0.6.1. One format, one catalog and one connect flow per sign-in kind, on the web, the desktop app,
the iPhone and Android alike. It replaces `kit/recipes.json`, Dreamshift's own manifest format and the hand-written
list the web had (`web/connectorCatalog.ts`, deleted).

## Goals

- **No format of our own.** Every connector is an MCP [`server.json`](https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json),
  wherever it comes from, read by one reader (`fromRegistry`, `kit/lib/manifest.mjs`). No screen, prompt or flow
  special-cases a service by its name.
- **The registries are the catalog.** GitHub's MCP Registry is the main list, the official MCP Registry behind it. We
  keep a setup of our own only where we add something a registry entry cannot say.
- The person sees the **whole** catalog (every source, with counts) and always sees **where an entry comes from**. We
  do not rate entries: there is no "tested", "verified" or trust badge, and the service sends no note text.
- Order by **popularity**, the same rule for every entry: nothing is ranked up for being ours.
- Connecting needs no agent chat when Dreamshift knows what to ask (a key, a value, an OAuth app's id). The agent stays
  as one button, "Do it for me".

## Connectors are server.json

A setup of ours (`kit/connectors/<id>.json`) and a team file are plain `server.json` files, valid against the official
schema (vendored in `kit/test/fixtures/server.schema.json`, checked offline by `kit/test/manifests.test.mjs`). What the
standard cannot say goes under `_meta["dev.dreamshift/connector"]`, which the reader takes only from our setups and team
files, never from a registry entry:

```jsonc
{
  "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  "name": "dev.dreamshift/linear",          // our setups: dev.dreamshift/<id>; the file is <id>.json
  "title": "Linear",
  "description": "Issues, projects and cycles",
  "version": "1.0.0",
  "websiteUrl": "https://linear.app",
  "icons": [{ "src": "https://raw.githubusercontent.com/taskdeskdev/taskdesk/master/web/public/connectors/linear.svg" }],
  "remotes": [{
    "type": "streamable-http",
    "url": "https://mcp.linear.app/mcp",
    "headers": [{ "name": "Authorization", "value": "Bearer {LINEAR_API_KEY}", "isSecret": true,
                  "variables": { "LINEAR_API_KEY": { "isSecret": true, "isRequired": true } } }]
  }],
  "_meta": {
    "dev.dreamshift/connector": {
      "category": "tasks",                  // work | tasks | code | cloud | sales | money | data | design | web | auto | other
      "serviceDomain": "linear.app",        // the service's domain, for its reach (Popularity)
      "keys": { "LINEAR_API_KEY": { "label": "Personal API key (lin_api_…)", "help": "Linear → Settings → …", "url": "https://linear.app/settings/account/security" } },
      "why": "key-guide",                   // our setups only: why it exists (kit/connectors/README.md)
      "reason": "Linear's own server with a personal API key: no browser sign-in, one key per workspace; …"
    }
  }
}
```

Other `_meta` fields: `auth` (`{ "kind": "oauth-app", "help", "url" }` or `{ "kind": "account", "provider": "google" |
"microsoft" | "github" }`), `accounts` (several accounts, `{ "env": NAME }` pins the address), `thisMachine` (our setups
only: drives this computer, never moves to a gateway; the command and its arguments), `platforms` (with `thisMachine`:
the computers it runs on, `darwin`, `linux`, `win32`; without it every one), `requires`, `note`, and for
`why: "more-power"` the registry entry it beats, `beats` (or `null`).

An `{UPPER_SNAKE}` variable of our setups and team files is the key's name in the vault as it is. A registry entry's
keys (the entries of an added team registry too: they are read as registry entries, only labeled `team`, and their
`_meta` is not read), and those of a server.json from an address, get names of their own: `MCP_`, the entry's id, then the variable
(`MCP_NOTION_API_KEY`); no setup or team file may name a key starting with `MCP_`, so an entry from outside never reads
a key that one of ours or the team's uses and Connect asks for it. Names never change once people stored keys under
them.
Package versions are exact (`kit/test/pinned.test.mjs`).

### Sign-in kinds

The reader sets `auth.kind` from the server.json (a secret header or variable is `key`, a remote without one `oauth`,
probed from its OAuth metadata when added) or from `_meta.auth`:

| `auth.kind` | What Connect does | Where the code is |
| --- | --- | --- |
| `none` | Adds it. | — |
| `oauth` | Adds it, then the browser sign-in (the server registers itself, DCR). | gateway |
| `cimd` | Same as `oauth`; the client id is the server's own client metadata document. | gateway, signinreturn |
| `oauth-app` | A form: the redirect address to copy, the app's client id and secret. Then the sign-in. | gateway |
| `key` | A form with one field per key (label, help, link to the key page). | kit secrets |
| `account` | Account address, then the provider's sign-in. | `kit/lib/providers/` |

## Sources

| `source` | What |
| --- | --- |
| `dreamshift` | Our setups, `kit/connectors/*.json` (kit/connectors/README.md: why each exists, when it goes) |
| `team` | Team server.json files and team registries (below) |
| `github` | An official MCP Registry entry that GitHub's MCP Registry lists too (its stars, owner, display name) |
| `registry` | An official MCP Registry entry GitHub does not list |

The badge says where an entry comes from, nothing more. Anthropic's connector directory
(`api.anthropic.com/mcp-registry/v0/servers`) answers an empty list (checked 2026-12-19); it is no source.

**Our setups** stay only where we add something (`_meta.why`): `account` (a sign-in Dreamshift does itself: Google,
Microsoft, the GitHub App), `key-guide` (the key page and the steps, Slack's app manifest), `oauth-app` (the service
does not let apps register; the steps for an own OAuth app), `this-computer` (drives this computer) or `more-power`
(clearly more than the registry entry, named in `beats`). Setups the registries now cover were deleted; a connector
someone made from one keeps its `recipe` and goes on working (`kit/test/dropped-setups.test.mjs`).
`node kit/scripts/setups-drift.mjs` checks both registries for each setup and prints keep, review or drop candidate.

Sources are data and neutral in the apps: the filter's Source menu comes from the keys of `facets.source`, and one map
(web `connectorBrowse.ts` `SOURCE_LABELS`; the phones the same) gives the known ones a neutral label and a one-line
note: `dreamshift` "Set up by Dreamshift", `team` "Your team", `github` "GitHub's MCP Registry", `registry` "Official
MCP Registry", the page's own `url` (a pasted address) "Your address"; an unknown key shows with its own name. Nothing is called tested,
verified or checked, and no source gets a warning colour. Every detail sheet and connect form shows where the entry
comes from and the same line: "No guarantee: Dreamshift does not check connectors. Connect only what you trust."

**Team**: server.json files in `~/.config/taskdesk/connectors.d/` (the person's own), `/etc/taskdesk/connectors.d/` on a
server (admins only; every person sees them; `<data>/connectors.d/` on a computer for one person;
`TASKDESK_TEAM_CONNECTORS_DIR` overrides) and a profile's `connectors/`
folder; and team registries, any MCP Registry (`/v0.1/servers`) a team runs: `taskdesk sources add <https-url>`, `list`,
`remove` (`kit/lib/sources.mjs`, read as the person, cached an hour). `taskdesk add <file-or-https-url>` takes one file.
A team file may not use the `dev.dreamshift` namespace, `thisMachine` or an `account` sign-in. A team file whose name is
a registry entry's replaces that entry.

**A registry entry that is the same server as a setup or a team file** (the same remote address or the same npm or
PyPI package) is left out; the setup takes its place and its GitHub stars.

## Popularity

Every entry has `popularity`, a number from 0 to 1 (`kit/lib/popularity.mjs`, the one rule). What counts is how
much the **service** behind an entry is used (Gmail, Outlook, Slack, Notion), not how many stars its MCP server has:
`popularity = 0.8 × reach + 0.2 × usage` (`REACH_WEIGHT`). Stars and downloads only order entries of about equal reach,
and the entries without a service behind them (a developer tool on `io.github.*`), which come after the known services.

- **usage**: how much the MCP server itself is used. Its repository's GitHub stars, log-scaled
  (`log10(1 + stars) / 5.5`, 1 at about 316,000 stars) and its package's monthly downloads (`log10(1 + downloads) / 8`,
  1 at 100 million): the larger of the two. Stars come from GitHub's MCP Registry, for setups and team files whose
  repository it does not list from GitHub's API (`api.github.com/repos/<owner>/<repo>`, no token, once a day).
  Downloads from npm (`api.npmjs.org/downloads/point/last-month/<pkg>`, unscoped names 128 at a time) and PyPI Stats
  (`pypistats.org/api/packages/<pkg>/recent`, `last_month`, one a second), once a day, only for entries the default
  page shows (not registry-only ones).
- **reach**: how much the service behind it is used. The rank of its domain in the
  [Majestic Million](https://majestic.com/reports/majestic-million) (the million domains with the most referring
  subnets), `1 − log10(rank) / 5` (rank 1 is 1, rank 100,000 is 0). Only a domain we can trust: a verified registry namespace
  (`com.notion/…` → notion.com; the registry checks DNS or HTTP for it; never `io.github.*`, never a name without a
  namespace), or a setup's or team file's `serviceDomain`, else its `websiteUrl`. Never a domain from a description or
  from the address of an unverified entry. A subdomain counts as its parent (`mcp.figma.com` → figma.com), but never a
  shared host (`*.vercel.app`, `*.workers.dev`, `*.github.io` …) or a public second level (`co.uk`).
  **One reach per domain**: when several entries get their reach from the same domain (Microsoft 365 and a dozen
  `com.microsoft/…` servers), only the most popular of them keeps it, with the reach it has (see Minimum use: a
  vendor's hosted server with its whole reach comes before a barely used server with half of it; with the same reach
  the most used one); on a tie the higher usage, then a setup or team file, then a GitHub entry. The others rank by
  their usage alone. Their `rank` stays visible. A setup can name the
  product's own domain as its `serviceDomain` so it does not compete with the vendor's other servers (Microsoft 365:
  office.com, while `com.microsoft/…` servers such as Azure share microsoft.com).
  **Minimum use**: a big domain alone does not lift a server nobody uses. When an entry's own stars or downloads are
  known and both stay under the floor (`USAGE_FLOOR`: 100 stars, 10,000 downloads a month), it keeps only half its
  reach (`LOW_USAGE_REACH`, `lowUsage`): a 16-star Wix server or a 29-star Stack Overflow one comes after Notion,
  Zapier and monday.com. An entry with no numbers of its own (a vendor's hosted server without a repository or
  package, Zoom, Asana) keeps its whole reach.

The service keeps the top 100,000 of the Majestic Million in `<data>/connector-domain-ranks.txt` (one domain per line,
about 1.4 MB). Once a week it asks `https://downloads.majestic.com/majestic_million.csv` with the list's Last-Modified (else its
ETag; never both, the server then ignores the date) and an unchanged list answers 304 and costs nothing; a new list is read as it streams in and the download
stops after rank 100,000 (7.7 MB of the 80 MB file, less on the wire with compression), so the whole file is never fetched or held in memory.
Downloads and stars are kept in `<data>/connector-popularity.json`, never in the repository. An entry without data
scores 0 on that part. `TASKDESK_DOMAIN_RANKS_URL=off` leaves reach out; an https address there is a ranking CSV used
instead: Majestic's columns (`GlobalRank`, `Domain`), `rank,domain` lines, or one domain per line in rank order.

The Majestic Million is published by Majestic-12 Ltd under
[CC BY 3.0](https://creativecommons.org/licenses/by/3.0/); Dreamshift uses its ranks, unchanged, to order the catalog.

## The catalog API

The service keeps one index of the official MCP Registry for the whole server (`<data>/connector-index.json`): a full
fetch once, then `updated_since` every 6 hours, a full one weekly; only `isLatest` and `status: active` entries, read by
`fromRegistry`. GitHub's MCP Registry (`api.mcp.github.com/v0.1/servers`: server.json with GitHub's facts in
`_meta["io.modelcontextprotocol.registry/publisher-provided"].github`) once a week into `<data>/connector-github.json`
(only the fields below). Its pages carry whole READMEs and the API offers no way to ask for less: at most 100 servers a
page, no compression, no ETag or Last-Modified, `updated_since` and field lists ignored; one refresh is 15 pages, about
25 MB (the older `/v0` sent each README twice, nearly double). An official entry matches a GitHub one by name, else by the one
official entry with its repository, remote address or package. Setups and team entries come from the kit
(`taskdesk catalog --json`).

`GET /api/connectors/catalog?q=&source=&kind=&category=&cursor=` (the person's own; an agent reads it too):

```jsonc
{
  "total": 1452,
  "facets": { "source": { "dreamshift": 25, "team": 0, "github": 1380, "registry": 95310 },  // always these four
              "kind": { "oauth": 610, "key": 420, "none": 380, "oauth-app": 5, "account": 3 },
              "category": { "code": 310 } },
  "entries": [ /* 50 */ ],
  "next": "50",                         // the next cursor, or null
  "indexing": false                     // true until the service has its first index
}
```

One entry:

```jsonc
{
  "id": "com.notion/mcp",               // what Connect and `taskdesk add` take: a setup's id or the registry name
  "name": "notion",                     // the connector's default name
  "title": "Notion",                    // GitHub's display name when it has one
  "about": "Official Notion MCP server",
  "publisher": { "name": "notion", "domain": "notion.com" },   // from the namespace; a domain only when verified
  "icon": "/connector-icons/<sha256>.svg",                    // or the owner's GitHub avatar, or null
  "category": "work",
  "source": "github",                   // dreamshift | team | github | registry
  "stars": 3900, "downloads": null,     // when known
  "popularity": 0.655,
  "org": true, "pushedAt": "2026-12-01T…",                     // GitHub's list only
  "runs": { "where": "remote", "host": "mcp.notion.com" },     // or { "where": "local", "package": "npm @scope/pkg@1.2.3" | "pypi pkg@1.2.3" | "command cua-driver" }
  "websiteUrl": "…", "repository": "https://github.com/…",
  "auth": { "kind": "oauth", "keys": [], "provider": "google", "help": "…", "url": "…" },  // provider, help, url when set
  "vars": [], "accounts": false, "tools": null,
  "connected": ["notion"],
  "registryName": "com.notion/mcp",
  "setup": { "why": "account" }         // our setups only
}
```

Order: without `q` and `source`, connected first, then setups, team and GitHub entries mixed by popularity;
registry-only entries never (they come with `source=registry`, or with `q`, after all others, and a connected one shows
anyway). With `q`, the best match first (`score` of web/search.ts, the one search rule of every app), registry-only ones
after the others, then popularity. `source`, `kind` and `category` take a comma list; each facet counts the entries that
match `q` and the two other filters. 50 per page.

Icons: our setups' files are served by the web app (`/connectors/<file>`, their `icons` point at the same file on
GitHub). A registry or team icon, or a GitHub owner avatar, is fetched once by the service and served from
`/connector-icons/<sha256 of the URL>.<png|svg>` (only URLs the catalog named, https only, at most 256 KB, image types
only, SVG with `content-security-policy: default-src 'none'`). The phone apps load the same addresses.

The phone apps' "Connect a service" (`GET /api/logins` `catalog`) and the setup agent's brief take the 10 most popular
entries that can run for the person (setups, team and GitHub entries; a `thisMachine` setup for another computer is
skipped and the next one comes up) and our setups (`server/connectorpicks.ts`, `topRows` in `server/connectorcatalog.ts`).
Their data starts with the service (the domain ranks too), so a fresh install's short list goes by popularity, not
by GitHub stars alone; the setup agent's brief, written once, waits up to 8 seconds for GitHub's list and the ranks.

The connect task's brief, `GET /api/connectors/prompt?id=&name=&failed=` → `{ prompt }` (`server/connectprompt.ts`,
read only, an agent may read it): `id` is any id the person's catalog shows (a setup, a team entry from their kit, a
GitHub or registry entry; a registry name a setup replaces is that setup) or a pick's id from `GET /api/logins`, else
404. `name` (optional, a connector name: lower-case letters, digits and dashes, else 400) is a connector of that service
that is there already, for a retry after its sign-in failed (`slack-2`): the brief then finishes that connector (its
key or its sign-in) and never adds the service again. When another service already uses the entry's plain name, the
brief takes the kit's next free name from `add --plan` (such as `linear-2`). `failed` (optional, up to 500 characters) is why the in-place
connect failed.

## Connecting

`POST /api/connectors/connect` `{ id, account?, email?, vars?: {NAME: value}, keys?: {NAME: value}, clientId?, clientSecret?, level? }`

1. `taskdesk add <id> --plan --json` (with `--account`) says what it will need: `{ name, keys: [names], vars: [names], kind }`.
2. Missing keys or vars: 400 with that plan, so the app shows the form.
3. Keys go into the vault one by one (`secret set --stdin`), the client secret too; vars and the client id go to `add`
   (`--var NAME=value`, `--client-id`).
4. `taskdesk add` then `apply`. The answer: `{ name, next: "done" | "signin" }`; `signin` comes with the sign-in link
   (the same as `POST /api/logins/login`).

Details of the server (`server/routes/connectorcatalog.ts`):

- Connect also takes `app` and `redirect` (as `POST /api/logins/login`). Missing values: 400
  `{ error, plan: { name, kind, keys, vars, missing }, missing: { keys, vars, clientId? } }` (`clientId: true` for an
  `oauth-app` without one). Only key and var names of the plan are taken. The client secret is stored as
  `<NAME>_CLIENT_SECRET` and handed to `add` as `--client-secret-key`. `next: "signin"` comes with `url` (and
  `loopback`, `callbackScheme` like the login route), or `device: "microsoft" | "github"` (the app starts that sign-in
  as today), or `error` when the sign-in cannot start (the connector is added either way); on a computer for one
  person with `command`, the kit's sign-in command for a terminal of the app.
- `connected` of a registry entry: the kit's `list --json` names its `registryName` or its remote address (`url`).

Every app shows the same form from the entry's `auth` and `vars`: one field per key (secure input, the help line, a
link to the key page), one per var, the account name (see Several accounts), the level (Fills at once / Asks you
/ Never for agents) and two buttons: **Connect** and **Do it for me** (the agent brief, `GET /api/connectors/prompt`,
built the same way for every service).

## Several accounts

Every connector that reaches an account of the person takes more than one, each under a name of its own: a second
Slack workspace, another Linear team, a client's Notion, a second Google address. One rule for all of them, with no
switch in a manifest: `accounts` is true for an entry that signs in or takes a key (`auth.kind` key, oauth, cimd,
oauth-app or account); false for one with nothing to sign in to (a second copy would be the same), a `thisMachine`
setup and GitHub (one sign-in for git, gh and its connector). `takesAccounts` in `server/connectorcatalog.ts`; the
apps only read `accounts`. A manifest's `_meta.accounts` only names the env that pins one account's address
(`{ "env": "USER_GOOGLE_EMAIL" }`); `true` is refused.

- A connector's name is its service plus an optional account: `linear`, `linear-acme` (the kit's `account`). Which
  connectors belong to a service the kit decides by origin (`madeFrom`: the same recipe, registry entry or address),
  never by name, so a foreign `slack-2` is no Slack account.
- A connected entry with `accounts` keeps its row's outline button, "Add account" (else the "Connected" badge). Its
  form asks for the account name and needs it: "Connected already as linear. Give this account a short name of its
  own…". A first connector of a service keeps the service's name and asks for none, Google and Microsoft too (their
  first account asks only for its address). One rule on every app: `accountRequired` (web/connectorBrowse.ts,
  `CatalogRules` on the iPhone and Android).
- Connect takes the name as typed and makes it the kit's (`accountName`: accents off, letters like đ and ł spelled
  out, lower case, other characters as dashes, "Big Client" → big-client, "Büro" → buro; the apps send it the same way),
  adds with `--account <name>`: `linear-acme`, its own keys (`LINEAR_API_KEY_ACME`, the kit's suffix), its own sign-in.
  The form names the service's keys (LINEAR_API_KEY); Connect stores each as the account's own (`accountKey`) and a
  400's `missing.keys` names them the form's way (`serviceKey`).
- The kit's plan names every connector of the service (`accounts`). Connect never saves over one that works, and
  never gives a second account the plain name the first one left (`linear` free, `linear-work` connected): without a
  name it answers 400 "It is connected already as linear-work. To add another account, give it a short name of its
  own." with `missing.account` = those names, so every app opens the form with the name field, also for a pasted
  address no catalog row knew. With a name that is taken: "You have an account named “acme” of it already". A
  connector of exactly this name that needs the person (not signed in, key missing) is finished by a plain Connect as
  before. `taskdesk add` follows the same rule on its own (it refuses and says `--account`).
- Rename (Settings › Connectors, a row's menu, N on the row under the pointer; web, iPhone and Android alike):
  `POST /api/connectors/rename { name, account }` gives the connector another account name (`linear` → `linear-work`,
  "" back to `linear`; kit `taskdesk rename <name> --account <short name>`). Its sign-in, keys (name, level, vault)
  and level stay; its folder rules, a failed sign-in, Inbox channels and scheduled chats that name it move along. Rows say `account` and `canRename` (every
  connector but GitHub's one sign-in and a sign-in still on the phone).
- "Do it for me" on a connected service: the brief (`others` in `connectPrompt`) says it is another account, asks the
  person for a short name on a card and adds it with `--account <short name>`, never over the connected one.
- Connected rows show the account: `linear-acme` → "Linear · acme" (`accountTitle` in `looksOf`); the phone apps'
  rows show the connector's name.

## The Connectors page

One layout on every app, calm like the Settings lists (one idea per row, nothing said twice, quiet secondary text):

- **Yours**: the connected connectors with their state (as today), each with its service's title and icon from the
  catalog (the first page's `connected` names; a name the catalog does not know keeps its name and first letter). The
  catalog below never repeats them as a group.
- **Search** over the whole catalog (`/` focuses it): the placeholder "Search N connectors" (N = the facets' source
  counts summed); no separate total.
- **Filters**: one row. First the category chips with counts ("All" first; one category at a time), then two chips at
  the row's end, "Source" and "Sign-in", each opening a menu of its values with counts (several may be ticked; "Clear"
  when any is). The row wraps when wide; when narrow the categories scroll sideways (faded at the edge) and Source and
  Sign-in stay in sight. Never a side column, never labelled rows of chips.
- **Results**: "Popular" ("Results" with a search), in the server's order, a connected entry in its place with an ok
  badge "Connected" instead of the button; then, with a search, "Official MCP Registry" as its own group. A row: icon,
  name, its `about` as the second line (wraps, never cut); on the right at most stars (when present, small and
  neutral, "48.2K") and the outline Connect button, "Add account" on a connected entry that takes more than one
  (Several accounts), or the "Connected" badge. No source, publisher or sign-in kind on
  rows: they are in the filter and the sheet. One click Connect only for an entry set up by Dreamshift or the team that
  asks nothing; any other opens its sheet first, and on a shared server it starts at "Asks you".
- **Paste an address or a manifest**: adds by URL or manifest file.
- **Detail sheet**, top to bottom: icon, name, publisher (name · domain) under it; `about`; a definition list Source,
  Runs (from `runs`: the remote host, or the package run on this server or computer, "On this server: npm x@1.2.3"), Sign-in (the kind's sentence, "A key you make at the service"), Stars ("8.7K on GitHub", when
  present), Category, and Publisher only when the header has none; the connect form; then one quiet note block (meta
  size, muted): how its source picks entries (no line when the label says it all), and
  "No guarantee: Dreamshift does not check connectors. Connect only what you trust."; then Close, "Do it for me"
  (quiet) and Connect (the one primary button).
- **Do it for me** starts a chat with the server's brief (`GET /api/connectors/prompt?id=<the entry's id>`, the same
  as the phone apps').
- **Connect form**: fields only from `auth` and `vars`. A key's label is its own label, else "API key" when it is the
  only key, else its name made readable; the placeholder is "Paste the key"; the env name never shows (also not in
  "Still needed: …"). Then "For agents" with the level.
