// Step-by-step guides for connecting a password manager (docs/logins.md "Connect a password manager step by step").
// For the agent that walks the person through it: GET /api/passwords answers them as `connectGuides`, and the
// Passwords setup item (setupitems.ts) points there. The order of the steps matters (in 1Password the vault must exist,
// and hold the logins, before the service account is made), and each manager has its traps; both are written down here
// once, so every agent leads the person the same way instead of finding them out on the person's time.

export type GuideManager = 'onepassword' | 'bitwarden' | 'keepassxc';

export interface ConnectGuide {
  manager: GuideManager;
  label: string;
  /** What the person needs before step 1. */
  needs: string[];
  /** In this order. Each step is one thing the person does (or you, where it says so). */
  steps: string[];
  /** What goes wrong, and what to say or do then. */
  pitfalls: string[];
  links: { label: string; url: string }[];
}

/** How to walk the person through any of the guides. */
export const GUIDE_RULES = [
  'Lead the person one step at a time, in the order given: one card per step (or two short ones together), with the link and the exact menu path on it, and what they see when it worked. Wait for their OK before the next step.',
  'They do the steps inside their own password manager; you cannot see their account. Open the pages for them (links on the card) and answer their questions, but never ask for a password, token, API key or master password in the chat: those go only into the hidden fields in Settings › Passwords and keys (open it beside the chat: `ui` open_local_browser "#/settings/passwords", then Connect).',
  'Tell them up front why it takes a few steps (a separate vault, then the logins into it, then a read-only access for exactly that vault) and that this keeps the rest of their passwords away from agents.',
  'Check at the end: `login_list` shows the logins of that vault. When it shows none or Dreamshift refused the credential, go through the pitfalls of that manager before anything else.',
  'Vaults that ask each time and payment cards are set up in the phone app (Settings › Passwords and keys › Your devices › Website logins), not with these fields. KeePassXC holds no cards for agents.',
];

export const CONNECT_GUIDES: ConnectGuide[] = [
  {
    manager: 'onepassword',
    label: '1Password',
    needs: [
      'A 1Password account where they may make service accounts: owner or administrator on Business or Teams, the family organizer on Families (1Password.com › Developer shows "Service account" then).',
      'The 1Password app or 1Password.com in the browser. The service account itself is made on 1Password.com (the Developer page), not in the desktop app.',
    ],
    steps: [
      'Make a new vault just for agents, e.g. "Agents": in the 1Password app the + next to Vaults in the sidebar (or 1Password.com › Vaults › New vault). It must be a vault of its own: the built-in Private (Personal, Employee) vault and the default Shared vault of a family account can never be given to a service account.',
      'Move or copy the logins agents may use into it: select them (⌘/Ctrl-click for several), right-click › Move (or Duplicate first and move the copy, when the login should stay in Private too; then the two copies are separate and a changed password must be changed in both). Only what agents may use without asking; keep banking and cards out.',
      'Now make the service account, after the vault exists: 1Password.com › Developer (sidebar) › Directory › Service account (1Password moves this page around now and then; the get-started link below shows the current path). Name it e.g. "Dreamshift", pick the vault "Agents" and give it only "Read items" (no write, no share).',
      'Copy the token (starts with ops_). 1Password shows it only once: "Save in 1Password" keeps a copy. Do not close the page before it is pasted.',
      'In Dreamshift: Settings › Passwords and keys › Connect › 1Password. Type the vault name exactly as in 1Password (same spelling, capitals and spaces), paste the token into the hidden field, Add. Dreamshift checks that the token reads that vault.',
      'You check: `login_list` shows the vault\'s logins. A login added to the vault later appears on its own (or `login_list` with refresh: true).',
    ],
    pitfalls: [
      'The person wants to give the service account their Private vault (or Personal, Employee, the family\'s default Shared vault): not possible in 1Password, by design. A new vault plus moving the logins in is the only way (steps 1 and 2).',
      'The service account was made before the vault, or for the wrong vault: the vaults of a service account cannot be changed after it is made. Make a new one for the right vault (and delete the old one on the Developer page).',
      'No "Service account" on the Developer page: the person is not owner or administrator (Business, Teams) or family organizer (Families), or an administrator has not allowed service accounts for them. Someone with those rights makes it, or allows it.',
      'Dreamshift says the token cannot read the vault: the vault name differs (a typo, a trailing space, another capital), or the service account got another vault. Compare the name; else make a new service account.',
      'The token is lost: it cannot be shown again. Make a new service account and delete the old one.',
      'Logins sit in a shared vault other people use too: they all see what agents use, and the vault\'s other logins become readable by agents. Better a vault only for agents.',
      'Removing it later: remove the vault in Dreamshift and delete its service account in 1Password, so the token stops working everywhere.',
    ],
    links: [
      { label: 'Service accounts: get started', url: 'https://developer.1password.com/docs/service-accounts/get-started' },
      { label: 'Move items to another vault', url: 'https://support.1password.com/move-copy-items/' },
    ],
  },
  {
    manager: 'bitwarden',
    label: 'Bitwarden / Vaultwarden',
    needs: [
      'Their Bitwarden account (bitwarden.com, bitwarden.eu, or a self-hosted Vaultwarden or Bitwarden on https), in the web vault in a browser.',
      'For the recommended way: a second email address for a separate agents account.',
    ],
    steps: [
      'Pick the way with the person. Recommended: a separate Bitwarden account for agents that only sees one collection (steps 2 to 7), because a Bitwarden API key opens the whole account it belongs to. Quicker but less separated: their own account with a folder "Agents" (then skip to step 8 and use their own account in steps 8 and 9); Dreamshift reads only that folder, but the key it holds could read everything in the account.',
      'Make the agents account: a new Bitwarden account with the second email, on the same server as theirs (bitwarden.com and bitwarden.eu are separate worlds; a self-hosted server has its own sign-up). A strong master password, kept in their own password manager.',
      'In their own account: make an organization (web vault › New organization; the free plan allows 2 people and 2 collections, enough for this) and in it a collection "Agents".',
      'Invite the agents account to the organization (Members › Invite) with access to only the collection "Agents", read only ("Can view"). Accept the invitation from the agents account\'s mailbox.',
      'Back in their own account: confirm the new member (Members › the agents account › Confirm). Until it is confirmed, the agents account sees nothing.',
      'Move the logins agents may use into the organization: select them in the web vault, then "Assign to collections" / "Move to organization", the organization and the collection "Agents". Only what agents may use; keep banking out of a vault that fills at once.',
      'Sign in to the web vault as the agents account and check the collection shows the logins.',
      'Still signed in as the account Dreamshift will use: Settings › Security › Keys › View API key (asks for the master password). It shows client_id (user.…) and client_secret.',
      'In Dreamshift: Settings › Passwords and keys › Connect › Bitwarden. Name: the collection ("Agents"; with the quick way the folder name). Server: leave it empty for bitwarden.com, https://vault.bitwarden.eu for an EU account, the own https address for Vaultwarden. Then client_id, client_secret and the master password of that account into the hidden fields, Add.',
      'You check: `login_list` shows the logins of that collection or folder.',
    ],
    pitfalls: [
      'Dreamshift cannot sign in with an EU account: the server field is empty. bitwarden.eu needs https://vault.bitwarden.eu.',
      'The agents account sees nothing: the member was not confirmed (step 5), the invitation was not accepted, or the collection was not given to it.',
      'Items moved into an organization belong to the organization: Bitwarden cannot move them back into the personal vault (only clone them). Say so before step 6, and move only what agents should use.',
      'The name typed in Dreamshift must match the folder, collection or organization exactly; else Dreamshift finds no logins (it never reads outside the name it was given).',
      'A Vaultwarden or self-hosted server on plain http, or with a certificate the server does not trust: Dreamshift refuses it. It must be https with a valid certificate.',
      'The master password of that account changes later: the connection stops working; connect it again with the new one.',
      'The API key signs in without two-step login. Removing it later: remove the vault in Dreamshift, then Keys › Rotate API key in Bitwarden, so the old key is worthless.',
      'The quick way with their own account: the key and master password in Dreamshift can open all of the account. Fine for some people, but say it plainly and offer the separate account.',
    ],
    links: [
      { label: 'Personal API key', url: 'https://bitwarden.com/help/personal-api-key/' },
      { label: 'Create an organization', url: 'https://bitwarden.com/help/about-organizations/' },
      { label: 'Collections', url: 'https://bitwarden.com/help/about-collections/' },
    ],
  },
  {
    manager: 'keepassxc',
    label: 'KeePassXC',
    needs: [
      'KeePassXC (or another KeePass app) on their computer and the database password.',
      'A way to get the .kdbx file onto this server: a sync folder (Syncthing, Nextcloud, …) keeps it current; a one-time copy works too, but then changes on the computer do not arrive.',
    ],
    steps: [
      'Recommended: a separate database only for agents (KeePassXC › Database › New database, e.g. agents.kdbx), because Dreamshift decrypts the whole file on the server. Protect it with a password (and a key file if they like), not with a hardware key: a YubiKey or other challenge-response key cannot be used on the server. Alternative: a group "Agents" in their existing database; then the whole database, with all its passwords, lies on the server, and Dreamshift only reads that group.',
      'Put the logins agents may use into it: in a separate database add them there (KeePassXC cannot always drag entries between two databases; adding the few needed entries is quickest). In the group variant: make the group "Agents" and drag the entries in (or Clone them first, to keep the originals in place).',
      'Get the file onto this server, readable by Dreamshift, e.g. ~/kdbx/agents.kdbx: a sync folder, or copy it there (you may do the copy yourself; the file is encrypted). A key file goes onto the server too, best not into the same synced folder.',
      'In Dreamshift: Settings › Passwords and keys › Connect › KeePassXC. Group: the group\'s name exactly ("Agents", a subgroup as "Agents/Deep"; in a separate database the group the entries are in, e.g. its root group\'s name). Path of the .kdbx on this server, the database password into the hidden field, the key file path when there is one, Add.',
      'You check: `login_list` shows the entries of that group.',
    ],
    pitfalls: [
      'The database is protected with a YubiKey (challenge-response): the server cannot open it. A separate database with a password (and maybe a key file) is the way.',
      'The path is the path on this server, not on their computer. Dreamshift must be able to read the file (and the key file): check that it exists there and is readable.',
      'Entries changed on the computer do not show up: the file on the server is an old copy. A sync folder fixes it; else copy the file again.',
      'Entries in the recycle bin and older versions of an entry are never read, by design.',
      'No logins: the group name does not match exactly (capitals, a subgroup needs its full path like "Agents/Deep").',
      'Payment cards are not read from KeePassXC; cards go into a Dreamshift vault that asks each time, or 1Password or Bitwarden.',
    ],
    links: [{ label: 'KeePassXC user guide', url: 'https://keepassxc.org/docs/KeePassXC_UserGuide' }],
  },
];

export const connectGuide = (m: GuideManager) => CONNECT_GUIDES.find((g) => g.manager === m);
