// Step-by-step guides for connecting a password manager (docs/logins.md "Connect a password manager step by step").
// One source for two readers: the person sees them in the Connect form of Settings › Passwords and keys (web, iPhone,
// Android; "Step by step", translated by each app's dictionary, the English text is the key), and the agent that walks
// the person through it reads the same plus its own notes. GET /api/passwords answers them as `connectGuides`; the
// Passwords setup item (setupitems.ts) and `login_list` point there. The order of the steps matters (in 1Password the
// vault must exist, and hold the logins, before the service account is made), and each manager has its traps; both are
// written down here once.
//
// The person-facing texts (needs, steps, pitfalls, link labels) speak to the person ("you") and are translated in
// web/i18n/<lang>/logins.ts, ios/Dreamshift/i18n/i18n-<lang>-protected.json and the Android assets
// i18n/<lang>-protected.json (server/pwguides.test.ts fails on a missing one). `agent` is for agents only, English.

export type GuideManager = 'onepassword' | 'bitwarden' | 'keepassxc';

export interface ConnectGuide {
  manager: GuideManager;
  label: string;
  /** What the person needs before step 1. */
  needs: string[];
  /** In this order. Each step is one thing the person does. */
  steps: string[];
  /** What goes wrong, and what to do then. */
  pitfalls: string[];
  links: { label: string; url: string }[];
  /** Notes for the agent that leads the person through it (not shown in the app). */
  agent: string[];
}

/** How an agent walks the person through any of the guides. */
export const GUIDE_RULES = [
  'Lead the person one step at a time, in the order given: one card per step (or two short ones together), with the link and the exact menu path on it, and what they see when it worked. Wait for their OK before the next step.',
  'They do the steps inside their own password manager; you cannot see their account. Open the pages for them (links on the card) and answer their questions, but never ask for a password, token, API key or master password in the chat: those go only into the hidden fields in Settings › Passwords and keys (open it beside the chat: `ui` open_local_browser "#/settings/passwords", then Connect; the same guide is shown there under Step by step).',
  'Tell them up front why it takes a few steps (a separate vault, then the logins into it, then a read-only access for exactly that vault) and that this keeps the rest of their passwords away from agents.',
  'Check at the end: `login_list` shows the logins of that vault. When it shows none or Dreamshift refused the credential, go through the pitfalls of that manager before anything else.',
  'Vaults that ask each time and payment cards are set up in the phone app (Settings › Passwords and keys › Your devices › Website logins), not with these fields. KeePassXC holds no cards for agents.',
];

export const CONNECT_GUIDES: ConnectGuide[] = [
  {
    manager: 'onepassword',
    label: '1Password',
    needs: [
      'A 1Password account in which you may make service accounts: owner or administrator on Business or Teams, family organizer on Families.',
      '1Password.com in a browser: service accounts are made there, not in the 1Password app.',
    ],
    steps: [
      'Make a new vault just for agents, e.g. “Agents”. Your Private vault cannot be used: 1Password never gives it to a service account.',
      'Move the logins agents may use into that vault (select them, right-click › Move). To keep a login in Private as well, duplicate it first and move the copy. Keep banking and cards out.',
      'Only now make the service account: 1Password.com › Developer › Directory › Service account. Name it “Dreamshift”, pick the vault “Agents” and allow only “Read items”.',
      'Copy the token (it starts with ops_). 1Password shows it only once: keep the page open until it is pasted here.',
      'Here: type the vault name exactly as in 1Password, paste the token and press Add.',
    ],
    pitfalls: [
      'You cannot pick your Private vault: no service account can get Private, Personal, Employee or a family’s Shared vault. Make a new vault and move the logins in.',
      'The service account has the wrong vault, or was made before the vault: its vaults cannot be changed later. Make a new service account and delete the old one.',
      'No “Service account” under Developer: only an owner, administrator or family organizer can make one.',
      'The token does not read the vault: check the name letter by letter, capitals and spaces too.',
      'Token lost: it cannot be shown again. Make a new service account and delete the old one.',
    ],
    links: [
      { label: 'Service accounts in 1Password', url: 'https://developer.1password.com/docs/service-accounts/get-started' },
      { label: 'Move items to another vault', url: 'https://support.1password.com/move-copy-items/' },
    ],
    agent: [
      '1Password moves the Developer page now and then; the get-started link shows the current path.',
      'Logins in a vault other people use too: all of its logins become readable by agents. Recommend a vault only for agents.',
      'Removing it later: remove the vault in Dreamshift and delete its service account in 1Password, so the token stops working everywhere.',
    ],
  },
  {
    manager: 'bitwarden',
    label: 'Bitwarden',
    needs: [
      'Your Bitwarden account (bitwarden.com, bitwarden.eu or your own Vaultwarden on https), open in the web vault.',
      'Best: a second email address for a separate agents account, because a Bitwarden API key opens the whole account.',
    ],
    steps: [
      'Make a second Bitwarden account for agents, with the second email address and on the same server as yours.',
      'In your own account: make an organization (the free plan is enough) and in it a collection “Agents”.',
      'Invite the agents account to the organization with access to only “Agents”, “Can view”. Accept the invitation from its mailbox.',
      'Back in your account: Members › the agents account › Confirm. Until then it sees nothing.',
      'Move the logins agents may use into the collection “Agents”. Keep banking out.',
      'Signed in as the agents account: Settings › Security › Keys › View API key. It shows client_id and client_secret.',
      'Here: “Agents” as the collection, the server (empty for bitwarden.com), client_id, client_secret and the agents account’s master password, then Add.',
    ],
    pitfalls: [
      'Quicker without a second account: a folder “Agents” in your own account and your own API key. Dreamshift reads only that folder, but the key could open the whole account.',
      'An EU account: the server must be https://vault.bitwarden.eu.',
      'The agents account sees nothing: the invitation was not accepted or the member not confirmed.',
      'Logins moved into an organization cannot be moved back into your own vault, only cloned.',
      'A self-hosted server must be on https with a valid certificate.',
      'The master password changes later: connect it again with the new one.',
    ],
    links: [
      { label: 'Bitwarden API key', url: 'https://bitwarden.com/help/personal-api-key/' },
      { label: 'Organizations', url: 'https://bitwarden.com/help/about-organizations/' },
      { label: 'Collections', url: 'https://bitwarden.com/help/about-collections/' },
    ],
    agent: [
      'Say the pitfall about moving into an organization before the step that moves the logins.',
      'The name in Dreamshift must match the folder, collection or organization exactly; Dreamshift never reads outside it.',
      'The API key signs in without two-step login. Removing it later: remove the vault in Dreamshift, then Keys › Rotate API key in Bitwarden.',
    ],
  },
  {
    manager: 'keepassxc',
    label: 'KeePassXC',
    needs: [
      'KeePassXC on your computer.',
      'A way to get the .kdbx file onto this server, best a sync folder (Syncthing, Nextcloud) so changes arrive.',
    ],
    steps: [
      'Make a separate database only for agents (Database › New database, e.g. agents.kdbx), with a password, not a hardware key.',
      'Add the logins agents may use to it, in a group “Agents”. Keep banking out.',
      'Put the file on this server, e.g. in a sync folder. A key file goes there too.',
      'Here: the group “Agents”, the path of the file on this server, the database password (and the key file’s path), then Add.',
    ],
    pitfalls: [
      'A database locked with a YubiKey cannot be opened on the server. Use a password, and a key file if you like.',
      'Your existing database works too, with a group “Agents”, but then the whole file with all its passwords lies on the server.',
      'The path is the one on this server, not on your computer.',
      'Changes do not show up: the file on the server is an old copy. A sync folder keeps it current.',
      'No logins: the group name must match exactly; a subgroup as “Agents/Deep”.',
      'Payment cards are never read from KeePassXC.',
    ],
    links: [{ label: 'KeePassXC user guide', url: 'https://keepassxc.org/docs/KeePassXC_UserGuide' }],
    agent: [
      'You may copy the .kdbx to the server yourself (it is encrypted); check that the file exists there and Dreamshift can read it.',
      'Entries in the recycle bin and older versions of an entry are never read, by design.',
    ],
  },
];

export const connectGuide = (m: GuideManager) => CONNECT_GUIDES.find((g) => g.manager === m);

/** Every person-facing text of the guides (the keys each app's dictionary must have). */
export const guideTexts = (): string[] => [
  'Step by step',
  'You need',
  'If something goes wrong',
  ...CONNECT_GUIDES.flatMap((g) => [...g.needs, ...g.steps, ...g.pitfalls, ...g.links.map((l) => l.label)]),
];
