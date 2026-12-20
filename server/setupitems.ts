// The setup checklist (docs/onboarding-research.md): a fixed list of setup items, coded here. Each item's state comes
// from a real check where one exists (`detect` in routes/setup.ts), plus a small file per person for what a check
// cannot see: "skipped", and "done" with who did it (the setup agent or the person). The definitions and `resolve`
// are pure (tested in setupitems.test.ts); the web draws them (web/SetupChecklist.tsx), and the setup agent gets the
// open ones in its prompt (setupPrompt.ts) and ticks them with `POST /api/setup-items/<id>`.
import { popularPicks, setupPicks } from './connectorpicks.ts';
import { APP_STORE, TESTFLIGHT_PUBLIC } from '../web/phoneapp.ts';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './store.ts';
import { type ManagerId, labelOf } from './pwmanagers.ts';

export type ItemId = 'model' | 'security' | 'import' | 'github' | 'place' | 'desktop' | 'folders' | 'connectors' | 'chrome' | 'logins' | 'mail' | 'cua' | 'dictation' | 'mac' | 'iphone' | 'whatsapp' | 'awake' | 'notify';
export type ItemState = 'done' | 'running' | 'todo' | 'skipped' | 'declined' | 'na';
export type DoneBy = 'agent' | 'person' | 'detected';
export type Platform = 'mac' | 'server';

export type SetupItem = {
  id: ItemId;
  title: string;
  /** One line: what it gives. */
  about: string;
  /** Not needed for a working Dreamshift; the checklist says "Optional". */
  optional?: boolean;
  /** Optional, but most people want it: the checklist says "Recommended" instead of "Optional". */
  recommended?: boolean;
  /** Only where its prerequisites can exist. Elsewhere the item is not shown at all. */
  only?: Platform;
  /** Only on macOS itself ('mac' is also the own service of the Linux desktop app): what needs pmset and the like. */
  macosOnly?: boolean;
  /** The manual path: the Settings section that does it (web `SettingsId`), and short steps. */
  manual: { open?: string; label: string; steps: string[]; terminal?: 'github' };
  /** For the setup agent: what it does, what the person still does, how it checks, and optional slow work that can run in the background while asking simpler questions (#1234). */
  agent: { how: string; you: string; check: string; background?: string };
  /** Only a computer can do it (TAS-291): the phone apps show this reason with the desktop app's join code instead of
   *  doing it there. Everything without it works from the phone as from the computer. */
  phone?: string;
  /** Other words on a server (`itemsFor('server')`): the base item is for a local install (the desktop app's own service). */
  server?: Partial<Pick<SetupItem, 'title' | 'about' | 'recommended' | 'manual' | 'agent'>>;
};

/** Where the desktop app comes from, per computer (the README's download table; the release `desktop` keeps the newest
 *  stable files under these fixed names). The one way in for people: git clone + install.sh is SETUP.md's developer path. */
/** The setup agent's steps for connectors: the services Dreamshift offers first and our setups (connectorpicks.ts). */
function connectorsHow(): string {
  const first = popularPicks();
  const rest = setupPicks().filter((p) => !first.some((f) => f.add === p.add));
  const ids = [...first, ...rest].map((e) => `${e.title} = \`${e.add}\``).join(', ');
  return `Ask which services the person uses: one card with \`multi: true\`, the most used ones as options (${first.map((e) => e.title).join(', ')}), and an input field for others (more: ${rest.map((e) => e.title).join(', ')}, or any other service). Add each with the kit: \`taskdesk add <id>\`, ids: ${ids}; other services: \`taskdesk search <service>\`. Keys only through the key store (\`taskdesk secret set <NAME>\` on a command card with \`secret: true\`). Browser sign-ins: the Connectors page (Connect) or the server browser.`;
}

const REL = 'github.com/dreamshiftdev/dreamshift/releases/download/desktop';
export const DESKTOP_DOWNLOADS = `Mac: ${REL}/Dreamshift-arm64.dmg (Apple silicon) or ${REL}/Dreamshift-x64.dmg (Intel), open it and drag Dreamshift to Applications; Windows: ${REL}/DreamshiftSetup.exe; Linux: ${REL}/Dreamshift-x86_64.AppImage (arm64: ${REL}/Dreamshift-aarch64.AppImage), or the .deb / .rpm (github.com/dreamshiftdev/dreamshift/releases/tag/desktop)`;

/** The checklist, in its order: on a local install (the desktop app's own service) the model, GitHub, then the offer
 *  of a server of the person's own early, then the rest. A server has its own order (SERVER_FIRST). */
export const SETUP_ITEMS: SetupItem[] = [
  {
    id: 'model',
    title: 'Model account',
    about: 'The account the agents think with: Claude, Google Antigravity, OpenAI Codex, OpenRouter or a local model.',
    manual: { open: 'accounts', label: 'Open accounts', steps: ['Settings › AI providers (⇧A)', 'Add: Claude, Google Antigravity, OpenAI Codex, OpenRouter, Ollama or LM Studio.'] },
    agent: {
      how: 'Check `GET /api/setup` (login) and `GET /api/providers`. With no account: a Claude login needs the person (`claude setup-token` in the embedded terminal, or the Accounts page); another provider\'s key goes into the key store only (`taskdesk secret set <NAME>`, hidden input), then add the provider with its defaults (`POST /api/providers` with only `kind`); a custom endpoint or another address needs an admin on a shared server.',
      you: 'Sign in to the provider (Claude, ChatGPT, Google), or type an API key into a hidden prompt',
      check: '`GET /api/providers`: the provider\'s status is ok; one short test turn answers',
    },
  },
  {
    id: 'security',
    title: 'Server security',
    optional: true,
    recommended: true,
    only: 'server',
    about: 'Server Security: a firewall that lets in only what Dreamshift needs, security updates (others after a safety delay), an hourly scan of what the internet reaches, and optionally a bot that fixes what matters. No guarantee: you stay responsible for your server.',
    manual: {
      label: 'Show steps',
      steps: [
        'Ask the setup session to harden the server, or as root: sudo /opt/taskdesk-deploy/scripts/server/secure.sh apply',
        'It reports every port that is still open to the internet. Undo any time: sudo /opt/taskdesk-deploy/scripts/server/secure.sh undo',
      ],
    },
    agent: {
      how: [
        'Offer it with Dreamshift\'s own card: `POST /api/server-security/settings {}` from you puts up the card with the three choices of Server Security (docs/server-security.md): "Dreamshift takes care of it (recommended)", "Base layer only", "I\'ll take care of it myself", with its no-guarantee note; do not make a card of your own for it. The person\'s choice hardens the server by itself when it is on (firewall, automatic security updates, SSH keys only, fail2ban while SSH stays public), keeps updates on a safety delay and scans every hour; with the first choice a Server Security bot fixes what matters. "Myself": mark `security` declined. Server Security never locks anyone out: closing public SSH stays a separate step (below).',
        '`GET /api/server-security` first: `network` says whether the server has the Dreamshift network (`mesh`). On the Dreamshift network: closing public SSH (SSH only over the network) is only for the person to click: `POST /api/server-security {action: "apply", closeSsh: true}` from you only puts the card of Dreamshift for it up (202), so do not make a card of your own for it; the run checks first that SSH over the network works and else leaves public SSH open (keys only, fail2ban) and says why, and public SSH opens again by itself after 10 minutes unless the person logs in over it or confirms (`{action: "confirm"}`, again a card). On the Dreamshift network, suggest closing public SSH once a computer has joined and the person has tested the SSH command in Settings › Environments › Advanced.',
        'After a choice that turns it on, the hardening starts by itself (as root through the server\'s own job, no sudo needed; `POST /api/server-security {action: "apply"}` only runs it again). Mark `security` running (`POST /api/setup-items/security` `{"action": "start", "note": "Hardening server in the background"}`). Tell the person in one plain line that hardening has started in the background (a few minutes) and move on to the simpler items instead of waiting. Check `GET /api/server-security` between items and before Step 3 until `state` is done or failed without writing internal notes or tool names to the chat. When done, report in a few short lines: what it set up, how SSH is reached now, and each port in `ports` with `exposure: open` (what listens there). Failed: say why from `message` in one line and offer to try again or Later. Undo on request: `{action: "undo"}`.',
      ].join('\n     '),
      you: 'Choose; nothing else',
      check: '`GET /api/server-security`: hardened, firewall and updates on; `GET /api/setup-items`: security done',
      background: 'Start `POST /api/server-security {action: "apply"}` and continue with quick items while packages and firewall rules apply; check `GET /api/server-security` between cards.',
    },
  },
  {
    id: 'github',
    title: 'GitHub',
    optional: true,
    recommended: true,
    about: 'Sign in to review and submit Dreamshift bug reports on GitHub. If you also use agents for coding, you can separately choose which repositories they can access.',
    manual: {
      terminal: 'github',
      label: 'Sign in to GitHub',
      steps: ['Sign in to GitHub opens a terminal here and github.com/login/device in your browser. Type the code the terminal shows on that page and authorize "Dreamshift Agents". That is all bug reports need (Report a bug, ⇧Q).', 'Agents should code for you too? Pick the repositories they may work in (all, or only some) on the page the terminal links. Only those: change them any time at github.com/settings/installations.'],
    },
    agent: {
      how: 'Check `gh auth status`. The sign-in hands its token to the GitHub CLI: on the person\'s own computer without `gh` (command not found), install it first with `POST /api/install` `{"only": ["gh"]}` (a pinned, checksum-checked release, no admin rights; `GET /api/install` until it is there). When it is not signed in, put the sign-in on a command card for the person: `taskdesk github login` (Dreamshift\'s GitHub App: the terminal shows a one-time code, the person types it at github.com/login/device; that alone is enough for bug reports). Then ask whether agents should code for them too; only then the person picks the repositories (the link the terminal shows, github.com/apps/taskdesk-agents/installations/new, or the own app\'s when the person set one in Settings › Connectors › GitHub; `taskdesk github app` shows it). A repository agents cannot reach later: the person adds it at github.com/settings/installations (the app › Configure). Never ask for a token in the chat.',
      you: 'Type a one-time code at github.com/login/device (and, to let agents code, pick the repositories)',
      check: '`gh auth status` shows the login; `GET /api/setup-items`: github done',
    },
  },
  {
    id: 'place',
    title: 'Your own server',
    optional: true,
    recommended: true,
    about: 'Dreamshift runs on this computer now. A server of your own keeps your agents working while this computer sleeps, and adds passwords and payments with your approval, protected mail and SMS codes. This computer stays fully usable without one.',
    manual: {
      label: 'Show steps',
      steps: [
        'Rent a new Ubuntu 24.04 machine (4 vCPU, 8 GB RAM), e.g. Hetzner CX33 (about €8.49 a month) or Hostinger KVM 2 (about $9 a month on a 2-year plan, $15 after).',
        'Desktop app: File › Set Up a New Server… › Make a setup token (in a browser: dreamshift.dev/setup/), and paste the user data it shows into the new machine; docs/deploy.md says where for each provider.',
        'The setup page shows the install step by step (10 to 15 minutes). At the end the desktop app asks to connect to the server: confirm it.',
        'A server you already have: over SSH run curl -fsSL https://dreamshift.dev/install.sh | sudo bash, then paste the invite link it prints (File › Server › Add Server…).',
      ],
    },
    agent: {
      how: [
        'Dreamshift runs on this computer (the desktop app with its local service). The welcome tour\'s first screen already asked where agents run, and the person picked this computer (or started a new server there that is not connected yet: then ask, and go on at step 3): offer a server of their own once more here, briefly: recommended, never required; this computer stays fully usable when they say no. Explain why in two or three short lines: agents keep working while this computer sleeps or is closed; passwords and payment cards with the person\'s approval, protected mail and calendar, SMS codes and the server browser need a server; the phone app reaches it from anywhere. Recommend Hetzner Cloud CX33 (4 vCPU, 8 GB, about €8.49 a month) or Hostinger KVM 2 (2 vCPU, 8 GB, about $9 a month on a 2-year plan, $15 after; bought at Hostinger first). Options: "Set up a server (Recommended)", "I already have a server", "Later", "No, keep this computer". Then walk the person through it, one step per card, and keep them in Dreamshift: give the exact link and the few clicks of their provider only, never a whole guide to read.',
        '1. The machine: the person signs up at the provider of their pick and rents it (their own step, with their payment): give the exact sign-up and create page links of that provider only.',
        '2. The walkthrough of docs/deploy.md: the person opens File › Set Up a New Server… › Make a setup token (in a browser: dreamshift.dev/setup/); it shows the user data with the token inside, made on their device (never ask for it in the chat). One card with the provider\'s link and exact path to the user data field from the table in docs/deploy.md section 1; Ubuntu 24.04, 4 vCPU and 8 GB RAM (2 vCPU and 4 GB at least), a region near them. Hostinger and other VPS without a user data field: the one-line variant the page shows, pasted into the provider\'s browser terminal.',
        '3. The install takes 10 to 15 minutes: the setup page shows each step, checks 443/tcp and 3478/udp from this computer and says which ports to open in the provider\'s firewall (docs/deploy.md, the firewall table). Go on with the next checklist items meanwhile and come back to this one when the page shows the invite link.',
        '4. Before connecting, say plainly what moves over: the desktop app moves the setup to the server by itself when it connects (server/joinhandover.ts): the name and settings, the welcome tour (done there, not asked again), the checklist, connectors with their keys, memory and CLAUDE.md, and this setup session itself, which goes on there with this chat. Claude and GitHub sign in once more on the server (their logins belong to this computer). Other chats so far stay on this computer; new chats run on the server.',
        '5. Connecting: the desktop app asks "Connect to <host>?" with the server\'s address; the person confirms. Tick this item right before (note: the provider and the server\'s address), then stop here without report_done: this session goes on on the server. If the app could not move it (an older server), the server\'s Import from your computer brings the rest over.',
        '"I already have a server": Ubuntu 24.04 with root SSH. With SSH access you were given, run `curl -fsSL https://dreamshift.dev/install.sh | sudo bash` there yourself; it prints an invite link at the end (`sudo taskdesk-join` makes a new one): the person pastes it into File › Server › Add Server…, then steps 4 and 5. Or keep agents here and add the machine as a place to run chats on over SSH (`POST /api/places`).',
      ].join('\n     '),
      you: 'Choose; for a server: rent the machine at the cloud provider and paste the user data, then confirm connecting',
      check: '`GET /api/setup-items`: place done (the desktop app has a server, or a place is online); on the server, its welcome tour opens',
      background: 'While the new server installs (10–15 min), mark `place` running and continue with the simpler checklist items; return once the invite link is ready.',
    },
    server: {
      title: 'Where agents run',
      recommended: false,
      about: 'A server (recommended: the full experience, keeps working while this computer sleeps), or this computer.',
      manual: { open: 'places', label: 'Open places', steps: ['Settings › Environments (⇧P)', 'Keep this computer, or add a server over SSH. For a server of its own, see docs/deploy.md.'] },
      agent: {
        how: 'Server: nothing to do (agents already run on this server).',
        you: 'Nothing',
        check: '`GET /api/places`: the place is online',
      },
    },
  },
  {
    id: 'desktop',
    phone: 'The desktop app runs on a computer: install it there and join with the code below.',
    title: 'Desktop app',
    optional: true,
    about: 'The Dreamshift desktop app for Mac, Windows and Linux: its own window and keys. Recommended over the browser tab.',
    manual: {
      label: 'Show steps',
      steps: [
        `Download the desktop app for your computer: ${DESKTOP_DOWNLOADS}. It updates itself.`,
        'With a server: on the first start paste your server\'s invite link (taskdesk://join?…; a new one: Settings › Environments › Add › Add computer, C; the app\'s first screen, "I already have a server › Dreamshift is already installed on my server", or File › Server › Add Server…).',
        'The item ticks itself the first time the app opens Dreamshift.',
      ],
    },
    agent: {
      how: `Give the person the download for their computer (${DESKTOP_DOWNLOADS}); ask which computer only when you cannot tell. The desktop app carries Dreamshift itself: never offer git clone, ./scripts/install.sh or another terminal command as the way to get it (a developer checkout is only SETUP.md's developer path). With a server, on the first start it takes an invite link (taskdesk://join?…) the person makes in Settings › Environments › Add › Add computer (C; only they can, never an agent). Joining from the app also connects that computer to this server by itself (its own Dreamshift is the computer's end). Never ask for root@, SSH logins or a hostname. Dreamshift records the first request from the app.`,
      you: 'Download and open the app, and paste the invite link',
      check: '`GET /api/setup-items`: desktop is done (Dreamshift saw a request from the desktop app)',
    },
  },
  {
    id: 'folders',
    title: 'Folders and repos',
    optional: true,
    about: 'The folders chats start in: your git repos under ~/Source.',
    manual: { label: 'Show steps', steps: ['Clone your repos into ~/Source (gh repo clone <owner>/<repo> ~/Source/<repo>).', 'New chats pick the folder by themselves (Auto), or you pick one.'] },
    agent: {
      how: 'Ask which repos the person works on (one card, input). Clone each into ~/Source with `gh repo clone` (sign in to GitHub first with `taskdesk github login` in the embedded terminal if needed; a repo it cannot reach: the person adds it to Dreamshift Agents at github.com/settings/installations).',
      you: 'Name the repos; sign in to GitHub once',
      check: '`GET /api/setup`: folders ≥ 1; `git -C ~/Source/<repo> status` works',
    },
  },
  // Server only, so it shows once Dreamshift runs on the server (after the place step); before connectors, since the
  // import brings them along.
  {
    id: 'import',
    phone: 'This brings over what is already on a computer: open the desktop app there.',
    title: 'Import from your computer',
    optional: true,
    recommended: true,
    about: 'Bring your setup over from your computer in one click: connectors and their keys, memory, your rules (CLAUDE.md), your git name, a password export.',
    only: 'server',
    manual: {
      open: 'import',
      label: 'Open Import',
      steps: [
        'Open the desktop app on your computer (Mac, Windows or Linux) and trust it in Settings › Your computer (⇧D).',
        'Settings › Import from your computer (⇧D, I): Scan, tick what you want, Import. Each part says done, skipped or failed.',
        'Without the desktop app: in a terminal on your Mac or Linux computer, taskdesk export-to <this server> brings the same over SSH.',
      ],
    },
    agent: {
      how: 'The import itself is the person\'s own click: its scan and run refuse agents. When the computer is not connected yet, help with the `mac` item first. Then open the list for the person with the app call `openImportComputer` (`POST /api/import-computer/open`) and ask them (one card) to scan, tick what they want and press Import; never read their keys or CLAUDE.md from the computer yourself. Without the desktop app, `taskdesk export-to <this server>` on their Mac or Linux computer does the same over SSH.',
      you: 'Open Settings › Import from your computer, tick what you want, press Import',
      check: '`GET /api/setup-items`: import done (Dreamshift marks it after an import with a part done)',
    },
  },
  {
    id: 'connectors',
    title: 'Connectors',
    optional: true,
    about: 'GitHub, Linear, Google, Slack, Notion, … for every agent.',
    manual: { open: 'connectors', label: 'Open connectors', steps: ['Settings › Connectors', 'Click Connect next to a service; sign in, or paste its key into the hidden field.'] },
    agent: {
      // Read when the brief is built: the popular services come from the registry index, which loads after start.
      get how() {
        return connectorsHow();
      },
      you: 'Sign in per service, or type a key into a hidden prompt',
      check: '`taskdesk doctor` shows each connector ready',
    },
  },
  {
    id: 'chrome',
    phone: 'Agents use the Chrome on your computer: set it up there.',
    title: 'Chrome for agents',
    optional: true,
    about: 'Agents check their work in your real Chrome, with your tabs and sign-ins.',
    only: 'mac',
    manual: { label: 'Show steps', steps: ['Install Google Chrome (google.com/chrome).', 'In Chrome open chrome://inspect/#remote-debugging and turn it on (Chrome 144 or newer).', 'Settings › Connectors (⇧M): search for Chrome DevTools and click Connect. Click Allow in Chrome when the first agent connects.'] },
    agent: {
      how: 'Check that Google Chrome is installed (the person installs it when not). Add the connector: `taskdesk add chrome-devtools`. The person opens chrome://inspect/#remote-debugging once and switches it on; open that page for them in Chrome. Then make one `chrome-devtools` call (list the pages): the person clicks Allow in Chrome once. Fallback only when this fails: the Claude in Chrome extension (SETUP.md section 4).',
      you: 'Switch on remote debugging in Chrome once and click Allow when Chrome asks',
      check: '`GET /api/setup-items`: chrome done (Chrome installed and the connector added); one `chrome-devtools` list_pages call works',
    },
  },
  {
    id: 'logins',
    title: 'Passwords',
    optional: true,
    recommended: true,
    about: 'Agents sign in and pay with logins and cards from Dreamshift\'s own vaults or your password manager (1Password, Bitwarden or KeePassXC), without ever seeing them. You decide which ones need your OK each time.',
    only: 'server',
    manual: {
      open: 'passwords',
      label: 'Open passwords',
      steps: [
        'Settings › Passwords and keys is always listed on a server: opening it (or its Passwords switch) turns Passwords on, also before the first vault.',
        'Quickest: Settings › Passwords and keys › a Dreamshift vault. Import the export file of your password manager, or add logins one by one, and pick its level: fills at once, asks you, or never for agents. Keep payment cards in a vault that asks you.',
        'Or connect your password manager: in it, a vault (Bitwarden: a folder or collection, KeePassXC: a group) with the logins agents may use. Then Settings › Passwords and keys: pick 1Password, Bitwarden or KeePassXC and add the vault with its read-only credential (1Password: a service-account token, Bitwarden: an API key and the master password, KeePassXC: the .kdbx path and password). It fills at once (free).',
        'Vaults that should ask you each time (and your cards): phone app › Settings › Passwords and keys › Your devices › Website logins. You approve each one with your fingerprint or face.',
        'Sites with "Sign in with Google" (or Microsoft, Apple): keep that account\'s login in a vault too, or sign in to it once in the server browser (⇧B).',
      ],
    },
    agent: {
      how: 'Do it for the person; they only choose. First `GET /api/passwords`: `phone` says whether the phone app is set up. Then one card (`ask_user`) where the person picks, never you, and never level free without their pick. The card must stand on its own for someone who has never heard of a vault: its `context` explains in plain, whole sentences (no bare option names, no jargon like "free" or "approval"), in this order: 1) What this is for: agents sign in to websites (login_fill, login_otp) and pay (card_fill) with logins and cards kept in a vault, a locked list of logins on this server; the agent never sees a password or card number, Dreamshift types it into the page. Recommend a small vault: only the logins agents need, not the whole password manager. 2) The two ways a vault can work: "Fills at once" means agents use a login whenever they need it, without asking (handy for low-risk sites); "Asks you each time" means every sign-in waits until the person approves it with their fingerprint or face on their phone (right for banking, shopping and payment cards; cards only ever go into a vault that asks). 3) Why the phone app comes up: the approval in "Asks you each time" happens in the phone app, so that kind of vault only works once the phone app is set up and joined to this server; it has nothing else to do with passwords. 4) What connecting a password manager means: instead of a Dreamshift vault, agents read logins from one vault of the person\'s 1Password, Bitwarden or KeePassXC (read-only). Each option gets a `description` of one whole sentence that says what happens next. With the phone app: "Asks you each time (Recommended)" (level "approval") / "Fills at once" (level "free") / "Use my password manager" / "Not now". Without the phone app, say plainly that right now only a vault that fills at once is possible and why (the asking happens on the phone), that this is fine for a start and a vault that asks can be added once the phone app is set up; offer "Start with a vault that fills at once" (description: agents can use these logins without asking; keep banking and cards out for now) / "Set up the phone app first" (description: then every sign-in can wait for your OK on the phone; we come back to passwords right after) / "Use my password manager" (description: agents read one vault of 1Password, Bitwarden or KeePassXC instead) / "Not now" (description: agents only use sites you sign in to yourself in the server browser). On "Set up the phone app first": do the phone app item (`iphone`) first, then come back here and ask again. On a pick, do every step yourself through the API (`api_list`, then `api`): 1) turn the Passwords feature on (`POST /api/settings` with `{features: {passwords: true}}`), 2) make the vault (`POST /api/passwords/vault` with `{name: "Agents", level}` as picked; an agent may make only the first vault), 3) logins in: add the few the person names (`login_change` create, with `generate: true` for new accounts), or import an export file: ask the person to export only the logins agents need (a folder or a selection in their manager; give the exact menu path, docs/passwords.md), find the file in Downloads, Desktop or Documents on their paired computer (`run_on_mac` with `ls`), check it with `POST /api/passwords/preview` and import it with `POST /api/passwords/import` with `{slug, macPath, deleteAfter: true}` (formats: `GET /api/passwords`). `deleteAfter` moves the plaintext export to the computer\'s Trash after a full import (nothing failed); say so in one line (the answer\'s `trashNote`), and when it stayed, ask the person to delete it. When the computer asks before each command, the call says so: then the person imports it with one click in Settings › Passwords and keys and deletes the file. Never ask for a password, token or file content in the chat. Then open Settings › Passwords and keys for them (always listed on a server) so they see the vault, and check. Connect instead: a vault in Settings › Passwords and keys for 1Password (a read-only service account for one vault, developer.1password.com/docs/service-accounts/get-started), Bitwarden or Vaultwarden (the API key and master password; best a separate account for agents) or KeePassXC (a .kdbx on the server, its password, a group); the credential goes only into the page\'s hidden fields. Sites that sign in with Google, Microsoft or Apple need that provider\'s login: in a vault, or signed in once in the server browser (⇧B). "Not now": manual sign-ins in the server browser (⇧B) need nothing now: say so and mark the item done.',
      you: 'Pick the level on one card; export only the logins agents need when you want them imported',
      check: '`login_list` lists at least one login and `card_list` the cards when there are some (never print a secret)',
    },
  },
  {
    id: 'mail',
    title: 'Mail and calendar',
    about: 'Gmail and Google Calendar or Microsoft 365 for the agents. Its sign-in stays on the server; set it to “Asks you” and each chat asks you on your phone first.',
    optional: true,
    manual: {
      open: 'connectors',
      label: 'Open connectors',
      steps: [
        'Settings › Connectors › Connect a service › Google Workspace (or Microsoft 365) › Connect, also in the phone app. A chat connects it with you.',
        'On a server: its level “Asks you” if each chat should ask you first.',
      ],
    },
    agent: {
      how: 'Ask which mail and calendar the person uses (Google or Microsoft, which addresses). Then follow the brief of `api` GET /api/connectors/prompt?id=google (or id=ms365): it adds each as a connector through the kit and the person signs in (Google in the browser, Microsoft with a device code); for Google it uses a client already here first and never starts a Google Cloud project without the person\'s yes on a card. Every sign-in stays on the server. On a shared server ask whether each chat should ask first: then the person sets its level to "Asks you" in Connectors (only the person sets a level, never you). "Asks you" protects it against agents, not against root on the server.',
      you: 'Sign in to the mail account, and pick its level',
      check: '`GET /api/setup-items`: mail done (a Google or Microsoft connector); one read-only call (list the calendars) works',
    },
  },
  {
    id: 'cua',
    phone: 'Agents use apps on your computer: the desktop app there installs it.',
    title: 'Computer use (Cua Driver)',
    optional: true,
    about: 'Only if you want it: agents use apps on this computer in the background, without taking your mouse. Off in Settings › Your computer › Computer use. After your yes, the desktop app installs it and keeps it up to date.',
    // On a Mac's own service it is about this Mac; on a server about the person's computer (the desktop app that joined
    // it). Not only on a Mac: a server left it out, so a yes in the welcome tour (whose permissions screen a server
    // cannot show) never came back as something the setup session offers to install.
    manual: { label: 'Show steps', steps: ['After your yes to computer use (the welcome tour\'s permissions screen, or Settings › Your computer › Computer use: on), the desktop app installs Cua Driver and its connector and keeps it up to date. On a Mac that needs an admin account (the first account of every Mac). If it is still missing, open the welcome tour again (⌘K › Welcome tour) and let it install what is missing.', 'In a terminal: cua-driver permissions grant. It walks you through Accessibility and Screen Recording for Cua Driver in System Settings › Privacy & Security.', 'Then Settings › Connectors (⇧M): search for Cua Driver and click Connect.'] },
    agent: {
      how: 'Never install Cua Driver, turn computer use on or ask for its permissions without the person\'s explicit yes in this chat (a card answer): a yes in the welcome tour followed by Skip on its permissions screen is "not now" (computer use stays off, this item is Later), so only offer it. Ask first, in one card, whether agents should use apps on this computer at all (for apps without a website; most chats need none). A no: turn computer use off (`POST /api/settings` with `{features: {computerUse: false}}`), decline this item and ask for no permission. A yes: before each macOS prompt, say in one sentence what it is for (Accessibility: Cua Driver presses buttons and types; Screen Recording: it sees the app). A yes also turns computer use on (`POST /api/settings` with `{features: {computerUse: true}}`): only then does the desktop app install Cua Driver (electron/cuadriver.cjs: Cua AI\'s signed release into /Applications/CuaDriver.app with ~/.local/bin/cua-driver, plus its connector, within about a minute; it keeps an installed one up to date without asking; a standard macOS account cannot write /Applications, then the app\'s log says so and nothing is installed). To install it now, start the welcome tour\'s install: `POST /api/install` with `{only: ["cua"]}`, then `GET /api/install` until it is ready (an item that failed shows its error); on the desktop app\'s own service that install is the app\'s (it must be open), never a second installer. Without its connector, add it (`taskdesk add cua-driver`). Read the two permissions with `cua-driver permissions status --json`; when one is off, run `cua-driver permissions grant` (opens a guide window).',
      you: 'Switch on Accessibility and Screen Recording for Cua Driver once in System Settings',
      check: '`GET /api/mac-permissions`: accessibility and screenRecording are true; `GET /api/setup-items`: cua done',
    },
    server: {
      title: 'Computer use on your computer (Cua Driver)',
      about: 'Only if you want it: agents use apps on your computer in the background, without taking your mouse. Off in Settings › Your computer › Computer use. After your yes, the desktop app on your computer installs it and keeps it up to date.',
      manual: {
        open: 'mac',
        label: 'Open Your computer',
        steps: [
          'Settings › Your computer › Computer use: on. The desktop app on your computer then installs Cua Driver within about a minute (on a Mac it needs an admin account, the first account of every Mac).',
          'Mac: in a terminal there, cua-driver permissions grant. It walks you through Accessibility and Screen Recording for Cua Driver in System Settings › Privacy & Security.',
          'Windows: nothing more to do. Linux: install Cua Driver yourself (github.com/trycua/cua); the desktop app finds it.',
        ],
      },
      agent: {
        how: 'Ask first, in one card, whether agents should use apps on the person\'s computer at all (for apps without a website; most chats need none), unless the welcome tour already got a yes (`GET /api/settings`: `features.computerUse` true). The tour in the Mac app installs Cua Driver and asks for both permissions on its own screen, also on a server; this item is still open when that screen was skipped, the desktop app is too old for it, or the computer is Windows or Linux. On a Mac the item ticks by itself once the Mac reports Cua Driver with both switches on. A no: turn computer use off (`POST /api/settings` with `{features: {computerUse: false}}`) and decline this item. A yes: turn it on (`POST /api/settings` with `{features: {computerUse: true}}`); the desktop app on the person\'s computer then installs Cua Driver by itself (electron/cuadriver.cjs: it looks for the yes every 30 s, then about a minute to install; the app must be open and connected to this server). It needs the person\'s computer: when none is paired, say so and leave the item open until the desktop app joined. On a Mac check it with `run_on_mac`: `test -x ~/.local/bin/cua-driver && ~/.local/bin/cua-driver permissions status --json`. Missing after a few minutes: the Mac account may not be an admin (it cannot write /Applications); say so. Installed: before the macOS prompts, say in one sentence what each is for (Accessibility: Cua Driver presses buttons and types; Screen Recording: it sees the app), then run `~/.local/bin/cua-driver permissions grant` with `run_on_mac` (opens a guide window there) and check the status again until both are true. Windows: the desktop app installs and runs it, no permissions. Linux: the person installs Cua Driver themselves. Then mark the item done (`POST /api/setup-items/cua` with `{action: "done"}`).',
        you: 'Switch on Accessibility and Screen Recording for Cua Driver once in System Settings (Mac)',
        check: '`run_on_mac`: `cua-driver permissions status --json` shows accessibility and screen_recording true (Mac), or the computer says it has Cua Driver (Windows); then `POST /api/setup-items/cua` done',
      },
    },
  },
  {
    id: 'dictation',
    title: 'Speech to text',
    about: 'Speak instead of typing: the mic in every app, and in the desktop app on a Mac hold fn to dictate into any app. On a Mac (macOS 26) and an iPhone (iOS 26) Apple\'s speech to text works on the device by itself; elsewhere a cloud service with your key, or a local model that fits this computer.',
    optional: true,
    manual: { open: 'voice', label: 'Open Voice', steps: ['On a Mac or an iPhone: nothing to do, Apple\'s speech to text on the device is the default (Settings › Voice shows it).', 'Elsewhere: Settings › Voice, pick a cloud service (OpenAI, OpenRouter, Gemini, xAI, ElevenLabs or your own server) and paste its key. A Gemini key of a personal Google account is free to start.', 'Or a model on this computer: Settings › Voice lists only the models that are fast enough here.', 'On a Mac, for hold fn: System Settings › Keyboard › "Press 🌐 key to" → Do Nothing; then in the desktop app View › Dictation › "Hold fn to dictate: allow Input Monitoring…", and allow the microphone when macOS asks.'] },
    agent: {
      how: 'Never download a speech model without the person\'s pick: a model that is too big fills the CPU and voice messages break off. Read `GET /api/speech`: `status.installed` says whether speech to text works here; `models[]` lists only the local models that fit this machine, each with its `role`. On a Mac with the desktop app or an iPhone, Apple\'s speech to text on the device is the default and needs nothing. Otherwise ask once in one card: a cloud service with their key (Gemini is free to start with a personal Google account; OpenAI or Mistral-class models are cheap and best for German), or a local model from `models[]` (say its size and that it runs on this computer). Cloud: `POST /api/speech/prefs {engine: "cloud", cloud: {provider}}`; the key is the person\'s to type in Settings › Voice, never yours. Local: `POST /api/speech/models/<id>/use` with the picked model\'s id (url-encoded); poll `GET /api/speech` until its `state` is `installed`. On a shared server only admins download models. On a Mac, for hold fn, tell the person to set System Settings › Keyboard › "Press 🌐 key to" to Do Nothing and to click View › Dictation › "Hold fn to dictate: allow Input Monitoring…" in the desktop app (it asks macOS for that permission; the microphone is asked at the first dictation). On a server the Mac app dictates with Apple\'s speech to text on that Mac (macOS 26) by itself: `GET /api/setup-items` then shows this item done, and nothing needs to be set up on the server for it.',
      you: 'Pick a cloud service or a model that fits; then say a sentence into the mic',
      check: '`GET /api/speech`: status.installed true (or Apple\'s speech on the device); `POST /api/speech/test` with a short WAV gives text',
    },
  },
  {
    id: 'mac',
    phone: 'Your computer connects itself once its desktop app joins with the code below.',
    title: 'Connect your computer',
    optional: true,
    about: 'Agents on the server can run things on your computer (Mac, Windows or Linux). The desktop app sets this up by itself once it is connected to this server.',
    only: 'server',
    manual: {
      open: 'mac',
      label: 'Open Your computer',
      steps: [
        `Install the desktop app on the computer: ${DESKTOP_DOWNLOADS}.`,
        'Make an invite link here (Settings › Environments › Add › Add computer) and paste it on the app\'s first screen ("I already have a server › Dreamshift is already installed on my server", or File › Server › Add Server…).',
        'Connecting is your OK: the app connects the computer as yours while it is open, Settings › Your computer (⇧D) shows it. On Windows and Linux the app also asks once per chat before an agent runs something there.',
      ],
    },
    agent: {
      how: 'First read `GET /api/mac`, before any card about the computer. A computer paired there (`macs` not empty) means this item is done: tick it and say nothing more about it. One waiting there (`pending`) is the person\'s computer that connected another way: tell them in one line to press Allow on the notice in the sidebar (or in Your computer, ⇧D; only they can, never an agent) and offer no install. Only when neither: the person installs the desktop app on the computer (' + DESKTOP_DOWNLOADS + ') and connects it to this server with an invite link they make in Settings › Environments › Add › Add computer (C; only they can, never an agent). The desktop app carries Dreamshift itself and connects the computer by itself once it is connected, as the person\'s own (no extra OK): never offer git clone, ./scripts/install.sh or another terminal command to connect a computer (that is only SETUP.md\'s developer path). Never ask for root@, an SSH login or a hostname. Then wait for the computer in `GET /api/mac`.',
      you: 'Install the desktop app and paste an invite link; nothing else',
      check: '`GET /api/mac`: online; one harmless `run_on_mac` works (Mac: kit.doctor; Windows, Linux: a file.read of a file in the home folder)',
    },
  },
  {
    id: 'iphone',
    title: 'Phone app',
    optional: true,
    about: 'Answer cards from your phone, approve sign-ins, payments and jobs on your computer, and get a push when a chat needs you.',
    // No steps: the button opens Settings › Environments › Add phone (web: `add-phone` in App.tsx), which walks through
    // it there (1. get the app from the App Store, 2. scan the code in it).
    manual: { open: 'add-phone', label: 'Set up the phone app', steps: [] },
    agent: {
      how: `Two cards (\`ask_user\`), in this order. Card 1 "Set up the Dreamshift phone app?": iPhone (Recommended) / Android / Later / No, I don't need it. On iPhone or Android: open Settings › Environments › Add phone beside the chat for the person (\`ui\` open_local_browser with url "#/settings/add-phone"; they can also use ⌘K → Environments: Add phone). That page walks through it: step 1 the app (an App Store QR code for the iPhone, ${APP_STORE}, "Dreamshift: AI Agents"; the beta is on TestFlight, ${TESTFLIGHT_PUBLIC}), step 2 the code to scan in the app, which joins and pairs in one scan (it carries the phone key, so agents never fetch it and only the person can open it). Card 2 says in one line to open Settings › Environments › Add phone (beside the chat in the desktop app and on the web; on a phone the person opens it themselves), install the app and scan the code there; do not repeat the page's steps, links or codes on the card. Its options: Done, phone paired / Back (put card 1 up again, unanswered, and follow the new pick) / Later / No, I don't need it. Android: Google Play is not live yet; say so on card 2 in one sentence: the Dreamshift team adds testers to its internal test on Google Play (the person asks in an issue on github.com/dreamshiftdev/dreamshift), or it is built from android/ (docs/android.md). Never send them to Xcode or \`pnpm mobile:install\`: that is only for developers who build the app themselves (SETUP.md, "iPhone and iPad app").`,
      you: 'Install the app (App Store on the iPhone; Android: the Google Play test), then scan the code on Settings › Environments › Add phone',
      check: 'The phone shows up (`GET /api/setup-items`: iphone done) and a test push arrives',
    },
  },
  {
    // Every messenger of the assistant chat (channels.ts), not only WhatsApp. The id stays 'whatsapp', so saved marks
    // (Later, No, done) and the order lists keep working after an upgrade.
    id: 'whatsapp',
    title: 'Messenger apps',
    about: 'Talk to your agents from WhatsApp, Telegram, Slack, Discord or email.',
    optional: true,
    manual: { open: 'chats', label: 'Open Messenger apps', steps: ['Pick a messenger in Settings › Messenger apps.', 'Follow its steps there, then add yourself as the one who may write.'] },
    agent: {
      how: 'First one card (`ask_user`): "Which messenger do you want to talk to your agents from?" with the options WhatsApp / Telegram / Slack / Discord / Email / Later (Later: skip this item). Then that messenger\'s own setup. WhatsApp: first the person types their own WhatsApp number in the app (Settings › Messenger apps › WhatsApp, the allowlist, their own step: tell them where, never set it yourself). Then make sure they have a second WhatsApp account with another number (e.g. WhatsApp Business as a second app with a second SIM, eSIM or prepaid number): their own WhatsApp can never be the linked one (a WhatsApp account cannot chat with itself; Dreamshift refuses it). Only then start the link (`POST /api/whatsapp/link`; the QR code also in `GET /api/whatsapp/status`) and show the QR code on a card (the `qrFile` as media), to scan with the second WhatsApp. Telegram, Slack, Discord or Email: open its page beside the chat (`ui` open_local_browser with url "#/settings/telegram", "#/settings/slack", "#/settings/discord" or "#/settings/email"); the page walks through it (Telegram: a bot of their own from @BotFather and its token; Slack: an app of their own from the manifest on the page and its tokens; Discord: a bot of their own and its token; Email: a mailbox of its own with an app password). The keys and who may write are the person\'s own steps on that page (`POST /api/channels/<id>/setup|link|allow` refuse agents): never ask for a token or password in the chat. Last, they send the one-time code the page shows once from their own account, which adds them as the one who may write. Say on the card that the page is open beside the chat; do not repeat its steps.',
      you: 'Pick a messenger. WhatsApp: add your own number, set up a second WhatsApp with a second number and scan the QR code with it. Telegram, Slack, Discord or Email: create its bot, app or mailbox on its page, then send the code once',
      check: 'Any messenger linked with someone allowed: `GET /api/whatsapp` (linked, allowed ≥ 1) or `GET /api/channels/<telegram|slack|discord|email>` (linked, `allow` not empty)',
    },
  },
  {
    id: 'awake',
    phone: 'This keeps your computer awake: turn it on there.',
    title: 'Keep awake',
    about: 'This computer does not sleep while a chat works, also with the lid closed.',
    optional: true,
    manual: { open: 'mac', label: 'Open settings', steps: ['Settings › Your computer: turn on Keep the computer awake (⇧W).'] },
    agent: {
      how: 'Turn on keep awake (`POST /api/settings` with keepAwake: true); if `GET /api/awake` returns a `command` (the sudoers rule on macOS or the polkit rule on Linux), put that one command on a card for the person (it needs their password). Windows needs no one-time command.',
      you: 'Type your computer password once',
      check: '`GET /api/settings`: keepAwake true; `GET /api/awake` ready',
    },
    // On a server keep awake is the person's computer's own: its service holds it awake while the server runs chats
    // there (on by default), and reports whether it may (macagent.ts `awakeHere`, `serverAwakeState`).
    server: {
      about: 'Your computer does not sleep while this server runs chats or apps on it, also with the lid closed.',
      manual: { label: 'Show steps', steps: ['On a Mac, keep awake needs a one-time rule: run this in Terminal on your computer and type your password once: f=$(mktemp) && echo "$(whoami) ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 1, /usr/bin/pmset -a disablesleep 0" > "$f" && osascript -e \'do shell script "install -m 0440 -o root -g wheel \'"$f"\' /etc/sudoers.d/pmset-awake.new && visudo -cf /etc/sudoers.d/pmset-awake.new && mv /etc/sudoers.d/pmset-awake.new /etc/sudoers.d/pmset-awake || { rm -f /etc/sudoers.d/pmset-awake.new; exit 1; }" with prompt "Dreamshift: allow keep awake" with administrator privileges\' && rm -f "$f"', 'Windows and Linux need no step: the desktop app keeps the computer awake while it works.'] },
      agent: {
        how: 'Keep awake is the person\'s computer\'s own here, not this server\'s (`POST /api/settings` keepAwake on the server does nothing for it). `GET /api/setup-items` says what the computer reports. A Mac needs the one-time sudoers rule for `pmset disablesleep`: check with `run_on_mac` `sudo -n -l /usr/bin/pmset -a disablesleep 1` (exit 0: ready). When it is missing, put this one command on a card as a command that runs on the computer (`commands` with `where: "mac"`: macOS asks for the person\'s password in its own window, since a command there has no terminal for a plain `sudo`; it writes the rule to a file sudo skips, checks it with `visudo -cf`, and only then puts it in place): `f=$(mktemp) && echo "$(whoami) ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 1, /usr/bin/pmset -a disablesleep 0" > "$f" && osascript -e \'do shell script "install -m 0440 -o root -g wheel \'"$f"\' /etc/sudoers.d/pmset-awake.new && visudo -cf /etc/sudoers.d/pmset-awake.new && mv /etc/sudoers.d/pmset-awake.new /etc/sudoers.d/pmset-awake || { rm -f /etc/sudoers.d/pmset-awake.new; exit 1; }" with prompt "Dreamshift: allow keep awake" with administrator privileges\' && rm -f "$f"`. When the computer says keep awake is off, turn it on with `POST /api/mac/awake` `{"on": true}` (or the person switches it in Settings › Your computer › Keep awake). Windows and Linux desktop apps hold the computer awake by themselves while they work: nothing to do unless it was turned off.',
        you: 'On a Mac: type your computer password once',
        check: '`GET /api/setup-items`: awake done (the computer reports keep awake on and allowed)',
      },
    },
  },
  {
    id: 'notify',
    title: 'Notifications',
    optional: true,
    about: 'A notification when a chat needs you.',
    manual: { open: 'notifications', label: 'Open notifications', steps: ['Settings › Notifications: allow notifications in this browser.', 'On the phone: allow them when the phone app asks.'] },
    agent: {
      how: 'This needs a click in the person\'s browser: ask them to open Settings › Notifications and allow them. With the phone paired, send a test push (`POST /api/push/test`).',
      you: 'Click Allow once',
      check: 'The person sees the test notification',
    },
  },
];

/** The order on a server: what a fresh server needs first (a model, GitHub, its security, the password manager, the phone), then
 *  the rest in the list's order. */
export const SERVER_FIRST: ItemId[] = ['model', 'github', 'security', 'logins', 'iphone'];

export const itemsFor = (platform: Platform, list: SetupItem[] = SETUP_ITEMS, os: string = process.platform) => {
  const here = list.filter((i) => (!i.only || i.only === platform) && (!i.macosOnly || os === 'darwin')).map(({ server, ...i }): SetupItem => (server && platform === 'server' ? { ...i, ...server } : i));
  // A computer's list follows the setup session's order too (the model from the tour first), so the checklist beside
  // the session ticks from the top down.
  const ordered = orderBy(here, platform === 'server' ? SERVER_FIRST : ['model', ...COMPUTER_FIRST]);
  // On a server computer use is about the person's computer: right after the step that connects it.
  // Keep awake there is that computer's too: right after computer use.
  return platform === 'server' ? after(after(ordered, 'cua', 'mac'), 'awake', 'cua') : ordered;
};
const after = (list: SetupItem[], id: ItemId, anchor: ItemId) => {
  const it = list.find((i) => i.id === id);
  if (!it || !list.some((i) => i.id === anchor)) return list;
  const rest = list.filter((i) => i !== it);
  rest.splice(rest.findIndex((i) => i.id === anchor) + 1, 0, it);
  return rest;
};
const orderBy = (here: SetupItem[], first: ItemId[]) => {
  const rank = (i: SetupItem) => (first.includes(i.id) ? first.indexOf(i.id) : first.length);
  return here.map((i, n) => ({ i, n })).sort((a, b) => rank(a.i) - rank(b.i) || a.n - b.n).map((x) => x.i);
};
/** Not asked in the setup session (they stay on the checklist and in its "Set up the rest" step): a notification
 *  asks the person's own click when it is first needed. */
export const LATER_ONLY: ItemId[] = ['notify'];
/** The setup session's order on a computer: the own server first (we recommend one, also after a start on this computer
 *  only), then what most people use from day one. */
export const COMPUTER_FIRST: ItemId[] = ['place', 'github', 'mail', 'chrome', 'iphone', 'whatsapp', 'dictation'];

/**
 * What the setup session asks, in its order, and what it leaves for later: GitHub only for software development (the
 * welcome tour's "How you use Dreamshift"; `developer` false = everyday work only, undefined = not answered: still asked).
 */
export function sessionItems(todo: SetupItem[], o: { platform: Platform; developer?: boolean }): { ask: SetupItem[]; later: SetupItem[] } {
  const later = todo.filter((i) => LATER_ONLY.includes(i.id) || (i.id === 'github' && o.developer === false));
  const rest = todo.filter((i) => !later.includes(i));
  if (o.platform === 'server') return { ask: rest, later };
  const rank = (i: SetupItem) => (COMPUTER_FIRST.includes(i.id) ? COMPUTER_FIRST.indexOf(i.id) : COMPUTER_FIRST.length);
  return { ask: rest.map((i, n) => ({ i, n })).sort((a, b) => rank(a.i) - rank(b.i) || a.n - b.n).map((x) => x.i), later };
}
export const isItemId = (id: string): id is ItemId => SETUP_ITEMS.some((i) => i.id === id);

/** What a real check found. `na`: the prerequisite is missing here (with the reason). */
export type Detected = { ok: boolean; detail?: string; na?: string };
/** The stored part: what no check can see. */
export type Stored = {
  skipped: Partial<Record<ItemId, number>>;
  /** "No, I don't need it": the person turned the item down (shown as not wanted; the agent never offers it again). */
  declined?: Partial<Record<ItemId, number>>;
  /** Slow setup work started in the background by the setup agent while asking simpler questions (#1234). */
  running?: Partial<Record<ItemId, { at: number; note?: string }>>;
  done: Partial<Record<ItemId, { by: 'agent' | 'person'; at: number; note?: string }>>;
  /** The person's setup task (the session that sets up the rest), kept so the app can show the checklist next to it. */
  task?: string;
  /** When Dreamshift first saw a request from the desktop app (Electron) of this person: the `desktop` item. */
  desktopAt?: number;
};
export type ItemStatus = { id: ItemId; state: ItemState; by?: DoneBy; detail?: string; at?: number };

/** One item's state: a passing check wins (done, by whoever marked it, else "detected"), then a mark, then "no", then a skip, then running in the background. */
export function resolveOne(id: ItemId, det: Detected | undefined, stored: Stored): ItemStatus {
  if (det?.na) return { id, state: 'na', detail: det.na };
  const mark = stored.done[id];
  if (det?.ok) return { id, state: 'done', by: mark?.by ?? 'detected', detail: det.detail, ...(mark ? { at: mark.at } : {}) };
  if (mark) return { id, state: 'done', by: mark.by, detail: mark.note ?? det?.detail, at: mark.at };
  if (stored.declined?.[id]) return { id, state: 'declined', detail: det?.detail, at: stored.declined[id] };
  if (stored.skipped[id]) return { id, state: 'skipped', detail: det?.detail, at: stored.skipped[id] };
  const run = stored.running?.[id];
  if (run) return { id, state: 'running', detail: run.note ?? det?.detail, at: run.at };
  return { id, state: 'todo', detail: det?.detail };
}

export const resolve = (items: SetupItem[], detected: Partial<Record<ItemId, Detected>>, stored: Stored): ItemStatus[] => items.map((i) => resolveOne(i.id, detected[i.id], stored));

/** The phone app item. A phone reaches a server only through its Dreamshift network (docs/mesh.md): the server's own
 *  node forwards port 5272 to the phone listener. Without the network (a computer without a server, or a server that
 *  has not set it up) the item is not applicable. */
export function phoneState(p: { mesh: boolean; phones: string[]; seen: boolean }): Detected {
  if (!p.mesh) return { ok: false, na: 'The phone app needs a Dreamshift server' };
  if (p.phones.length) return { ok: true, detail: p.phones.filter(Boolean).join(', ') || `${p.phones.length} phone${p.phones.length === 1 ? '' : 's'}` };
  return p.seen ? { ok: true, detail: 'Phone paired' } : { ok: false };
}

/** One messenger as the checklist sees it: WhatsApp's `GET /api/whatsapp` summary, the others' `GET /api/channels/<id>`. */
export type MessengerSeen = { label: string; available: boolean; linked: boolean; allowed: number; connected: boolean };

/** The messenger item (id 'whatsapp'): done once any messenger is linked and someone may write to it; not applicable
 *  when every messenger is turned off on this server. */
export function messengerState(all: MessengerSeen[]): Detected {
  const here = all.filter((m) => m.available);
  if (!here.length) return { ok: false, na: 'Turned off on this server' };
  const ready = here.filter((m) => m.linked && m.allowed > 0);
  if (!ready.length) return { ok: false };
  return { ok: true, detail: ready.map((m) => (m.connected ? m.label : `${m.label} (offline now)`)).join(', ') };
}

/**
 * Computer use on a server: about the person's computer, not the server. Waits for the yes (Settings › Your computer › Computer use ›
 * Computer use, or the welcome tour), then for a computer; done once that computer says it has Cua Driver (cap `cua`,
 * a Windows PC or a Linux desktop) or the setup agent checked it there and marked it (a Mac's permissions are only
 * known on the Mac). Fixed texts only: the web translates the detail as a whole.
 */
export function serverCuaState(o: { allowed: boolean; computer: boolean; cua: boolean; mac?: { accessibility: boolean; screenRecording: boolean } | null }): Detected {
  if (!o.allowed) return { ok: false, detail: 'Waiting for your yes to computer use' };
  if (!o.computer) return { ok: false, detail: 'Needs your computer: connect it to this server with the desktop app' };
  if (o.cua) return { ok: true, detail: 'Ready on your computer' };
  // A Mac says it has Cua Driver with its two macOS switches (macagent.ts `cuaHere`), not as a cap.
  if (o.mac) return o.mac.accessibility && o.mac.screenRecording ? { ok: true, detail: 'Ready on your computer' } : { ok: false, detail: 'Allow Accessibility and Screen Recording for Cua Driver on your computer' };
  return { ok: false, detail: 'Install and allow it on your computer' };
}

/** Computer use on this computer (the item `cua` on the desktop app's own service): Cua Driver found and its connector
 *  added; on a Mac also its two macOS switches (`perms`, macperms.ts). A Windows PC or a Linux desktop has no such
 *  switches (`perms` null). Fixed texts only. */
export function localCuaState(o: { installed: boolean; connector: boolean; perms: { accessibility: boolean; screenRecording: boolean } | null }): Detected {
  if (!o.installed) return { ok: false, detail: 'Cua Driver is not installed' };
  const missing = o.perms ? [o.perms.accessibility ? '' : 'Accessibility', o.perms.screenRecording ? '' : 'Screen Recording'].filter(Boolean) : [];
  if (missing.length) return { ok: false, detail: `Allow ${missing.join(' and ')}` };
  return o.connector ? { ok: true, detail: 'Ready' } : { ok: false, detail: 'Connector not added (Settings › Connectors: Cua Driver)' };
}

/** Keep awake on a server (the item `awake`): the person's computer holds itself awake while the server runs chats there.
 *  `computers`: each online computer, its platform and its report (macagent.ts `awakeHere`). A Windows or Linux desktop
 *  app holds itself awake while it works and reports nothing: done. A Mac without a report runs an older service: it
 *  says nothing until it is updated, so that is no tick. Fixed texts only. */
export function serverAwakeState(o: { paired: boolean; computers: { platform: 'mac' | 'windows' | 'linux'; awake: { on: boolean; ready: boolean } | null }[] }): Detected {
  if (!o.paired) return { ok: false, detail: 'Needs your computer: connect it to this server with the desktop app' };
  if (!o.computers.length) return { ok: false, detail: 'Your computer is offline' };
  if (o.computers.some((c) => (c.awake ? c.awake.on && c.awake.ready : c.platform !== 'mac'))) return { ok: true, detail: 'On' };
  if (o.computers.some((c) => c.awake && !c.awake.on)) return { ok: false, detail: 'Turned off on your computer' };
  if (o.computers.every((c) => !c.awake)) return { ok: false, detail: 'Update Dreamshift on your computer' };
  return { ok: false, detail: 'Needs a one-time step on your computer' };
}

/** Keep awake on a local install (the desktop app's own service): on, and this computer lets Dreamshift hold it awake
 *  (macOS: the pmset sudoers rule; Linux: systemd-inhibit), as Settings › Your computer says. Fixed texts only. */
export const localAwakeState = (o: { on: boolean; ready: boolean }): Detected => (!o.on ? { ok: false } : o.ready ? { ok: true, detail: 'On' } : { ok: false, detail: 'Needs a one-time step on your computer' });

/** The passwords item's done text: the password managers the person's website-login vaults really come from
 *  (Dreamshift's own vaults, pwstore.ts, or 1Password, Bitwarden, KeePassXC), never "1Password" for all of them. */
export function loginsState(vaults: { manager?: ManagerId }[]): Detected {
  if (!vaults.length) return { ok: false };
  // Fixed texts only: the web translates the detail as a whole (web/setupItems.ts, web/i18n/de/onboarding.ts).
  const kinds = [...new Set(vaults.map((v) => v.manager ?? 'onepassword'))];
  if (kinds.length > 1) return { ok: true, detail: 'Several password managers connected' };
  if (kinds[0] === 'taskdesk') return { ok: true, detail: vaults.length > 1 ? 'Dreamshift vaults set up' : 'Dreamshift vault set up' };
  return { ok: true, detail: `${labelOf(kinds[0])} connected` };
}

/** The items the setup agent still has to do: open (todo or running in the background), not skipped, not marked. */
export const openItems = (items: SetupItem[], statuses: ItemStatus[]) =>
  items.filter((i) => {
    const st = statuses.find((s) => s.id === i.id)?.state;
    return st === 'todo' || st === 'running';
  });

/** Whether an item has slow work that can run in the background while asking simpler questions (#1234). */
export const hasBackgroundWork = (item: SetupItem): boolean => !!item.agent.background;

export type Action = 'done' | 'undone' | 'skip' | 'decline' | 'unskip' | 'start';
export const ACTIONS: Action[] = ['done', 'undone', 'skip', 'decline', 'unskip', 'start'];
/** A change to the stored part. `by` only for done. */
export function applyAction(s: Stored, id: ItemId, action: Action, by: 'agent' | 'person', note?: string, now = Date.now()): Stored {
  const skipped = { ...s.skipped };
  const declined = { ...(s.declined ?? {}) };
  const running = { ...(s.running ?? {}) };
  const done = { ...s.done };
  if (action === 'done') {
    done[id] = { by, at: now, ...(note?.trim() ? { note: note.trim().slice(0, 200) } : {}) };
    delete skipped[id];
    delete declined[id];
    delete running[id];
  } else if (action === 'start') {
    running[id] = { at: now, ...(note?.trim() ? { note: note.trim().slice(0, 200) } : {}) };
    delete skipped[id];
    delete declined[id];
    delete done[id];
  } else if (action === 'undone') {
    delete done[id];
    delete running[id];
  } else if (action === 'skip' || action === 'decline') {
    (action === 'skip' ? skipped : declined)[id] = now;
    delete (action === 'skip' ? declined : skipped)[id];
    delete done[id];
    delete running[id];
  } else {
    // unskip: back on the list, from "later" and from "no".
    delete skipped[id];
    delete declined[id];
    delete running[id];
  }
  return { ...s, skipped, declined, running, done };
}

// The file: <data>/setup-items.json (single user) or <data>/people/<person>/setup-items.json.
const fileOf = (person: string | null) => (person ? path.join(DATA_DIR, 'people', person, 'setup-items.json') : path.join(DATA_DIR, 'setup-items.json'));

export function loadStored(person: string | null): Stored {
  try {
    const raw = JSON.parse(fs.readFileSync(fileOf(person), 'utf8')) as Partial<Stored>;
    return {
      skipped: raw.skipped ?? {},
      declined: raw.declined ?? {},
      running: raw.running ?? {},
      done: raw.done ?? {},
      ...(typeof raw.task === 'string' ? { task: raw.task } : {}),
      ...(typeof raw.desktopAt === 'number' ? { desktopAt: raw.desktopAt } : {}),
    };
  } catch {
    return { skipped: {}, done: {} };
  }
}

export function saveStored(person: string | null, s: Stored) {
  const f = fileOf(person);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  // A file of its own, then renamed over: a crash mid-write must not leave a cut-off file (loadStored reads it as empty).
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, f);
}

/** A Google or Microsoft mail/calendar connector by its kit name (google, google-work, ms365, outlook-private, …). */
export const isMailConnector = (name: string) => /^(google|gmail|gcal|ms-?365|microsoft|outlook)(-|$)/i.test(name);

/** The desktop app's User-Agent carries "Electron/<version>" (electron/main.cjs keeps it for the main window). */
export const isDesktopAgent = (ua: string | undefined) => !!ua && /\bElectron\//.test(ua);

// People whose desktop app is already recorded: one file write per person, not one per request.
const desktopKnown = new Set<string>();

/** Called for every API request: the first request from the desktop app ticks the `desktop` item. */
export function noteClient(person: string | null, ua: string | undefined, now = Date.now()) {
  if (!isDesktopAgent(ua)) return;
  const key = person ?? '';
  if (desktopKnown.has(key)) return;
  desktopKnown.add(key);
  try {
    const s = loadStored(person);
    if (!s.desktopAt) saveStored(person, { ...s, desktopAt: now });
  } catch {
    desktopKnown.delete(key);
  }
}
