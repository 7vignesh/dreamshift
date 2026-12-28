# Dreamshift's own password manager

Dreamshift keeps website logins, payment cards and notes in vaults of its own, on the person's Dreamshift server. This is
the default way. 1Password, Bitwarden and KeePassXC stay as connected password managers (docs/logins.md): their
logins stay in that app and Dreamshift reads them from there. A connected vault can be copied in once or kept in sync,
and every common password manager's export file can be imported, so nobody depends on outside software.

Code: `server/pwstore.ts` (vaults, sealing, levels, the manager for the website logins, agent changes),
`server/pwimport.ts` (the importers), `server/routes/passwords.ts` (API), `web/PasswordVaults.tsx` (Settings ›
Passwords). Tests: `server/pwstore.test.ts`, `server/pwimport.test.ts`.

Keys for programs and agents (API keys, tokens, OAuth clients, bot tokens) are items of kind `secret` in the same
vaults, shown on Settings › Passwords and keys › Keys: [secrets.md](secrets.md). They never reach website AutoFill or the phones' vault
lists. Vaults also run on a computer now (the vault tokens in `<data>/secrets`, on a Mac in the Keychain service
`taskdesk-vault`).

## Levels

Every vault has a P-256 key pair. Each secret field of an item (username, password, one-time-code secret, notes, a
card) is sealed on its own to the vault's public key with the same ECIES as `server/sealed.ts`. The AAD is
`taskdesk-pw/v1\n<person>\n<vault>\n<item>\n<field>`, so a field cannot be passed off as another one. Writing (an
import, a new item, a change of one field) needs only the public key. Reading needs the private key, which is the
vault's token (`tdv_…`). The level decides where that token is:

| Level | Where the key is | Agents |
| --- | --- | --- |
| Fills at once (`free`) | the service-only store (`tokenstore.ts`), like a free 1Password vault | fill at once |
| Asks you (`approval`) | only sealed to the person's devices (phone, computer) for `release`, like an on-request vault | after the person's approval on a device (Face ID, Touch ID, Windows Hello, the desktop app's confirmation), for that chat and site |
| Never for agents (`never`) | only sealed to the person's devices for `keep` | never; agents can still save new logins into it |

The same sealing keeps a connector's sign-in at "Asks you" (Connectors, `server/connseal.ts`): an item of the person's vault that asks, opened by one of their devices per chat (docs/security-model.md).

Each device also gets a `keep` copy of every vault's key (`StoredVault.keep` for the phone, `keepMac` for the
computer), so it can read all of its person's vaults itself. A vault that asks or never fills needs at least one
device: the phone app, or this computer set up in Settings › Passwords and keys › Your devices. Linking the two gives each the
other's vaults (docs/logins.md "Devices").

### Devices

Every computer counts as a device, the same way as the phones: a Mac (its Secure Enclave, Touch ID), a Windows PC and a
Linux desktop (the desktop app's key: Windows keeps it with its data protection and asks Windows Hello where it is set
up, else a confirmation; Linux keeps it in the keyring, or a file only that user can read, and asks with a
confirmation, since Linux has no Touch ID equivalent). A person can set up any number of computers, mixed. Each is set
up under Settings › Passwords and keys › Your devices (its own row, C), links with the phone through the same pairing, keeps its
own `keep` copies, approves releases of vaults and of "Asks you" connectors (a request goes to every device, any one
decides), and is removed on its own: only its copies go, the phone and the other computers keep theirs. docs/logins.md
"Devices" and "Windows and Linux" have the details and where Windows and Linux are weaker than the Mac.

Free and approval vaults are website-login vaults of `sitelogins.ts` with manager `taskdesk` (`pwmanagers.ts`).
Because the token is just a token there, `login_fill`, `login_otp`, `login_list`, `card_fill` and the approvals (Face
ID on the phone, Touch ID on a Mac, Windows Hello or the desktop app's confirmation on Windows and Linux) work for them
unchanged. An approval hands the server the vault's key for the
seconds it reads the approved items, exactly like an on-request 1Password vault.

Moving up (free → approval → never) works on the server: it seals the key to the person's devices and forgets its own copy.
Moving down needs the key, which only the phone holds: the phone app opens its `keep` copy after the person's
approval and hands it over for that one change (`setLevel` with the token, see "On the phone"). A free vault can be shown and edited in the web app; protected vaults show titles and
websites only, and their secret fields can be replaced but not read there.

## The page

Settings › Passwords and keys (G P) starts with the person's vaults: what they use every day comes first. Below them: "Keys for
agents and programs" (one row that opens Settings › Passwords and keys › Keys; the key vaults are not listed here), Your devices, and
"Connected password managers" (1Password, Bitwarden, KeePassXC). A manager is added with Connect there; the setup
choices show only while connecting, never as boxes before the first vault. Keys and tokens are on Settings › Passwords and keys › Keys
([secrets.md](secrets.md)).

## Names

A vault's id is its slug, made from its first name (`work` for "Work"). Rename (Settings › Passwords and keys › a vault › Rename,
R; `POST /api/passwords/rename {slug, name}`, the person only) changes only the name: the slug stays, so the sealed fields
(their AAD names the slug), the tokens, `login_fill`/`login_change` (`vault` is the slug) and the phone apps go on
unchanged, and the phones show the new name at their next read of `GET /api/vault/passwords`. A new vault that takes a
renamed vault's old name gets the next free slug (`work-2`). The Mac's Touch ID dialog and the iPhone's approval show a
name that does not fit its slug together with the slug ("Dreamshift (acme)"), so a server cannot pass one vault off
as another.

Connected vaults keep their name current the same way: renamed in 1Password, the next list read takes the new name
(item vaults: the Mac's and the phones' sync sends the vault's title, `syncItemVaults`/`setPhoneList`; free vaults on
the server: when a read by the old name fails and the token reads exactly one vault, that vault's name now, `byName` in
`sitelogins.ts`). The slug stays here too.

Stored in the clear: titles, websites, folders, a card's last 4 digits and expiry. The server needs them to match a
site and to list items.

## Items

Logins, cards, notes and passkeys (see "Passkeys" below). A change never loses a value: the old sealed fields go into the item's history (10
versions; the oldest always stays, so many changes in a row never push out the original). A delete goes to the archive (restorable); only the person deletes for good. Data:
`<data>/passwords/<person>/<vault>.json` (0600).

## Agents

- `login_list` names the person's Dreamshift vaults to save new logins in.
- `login_change` on a Dreamshift vault runs at once, without an approval: create (with `generate: true` a strong
  password is made on the server), edit (history kept; never the website or the title of a saved login, so an agent
  cannot send a password to another site, and never an empty field), delete (to the archive), move (only out of a free vault and
  never into a less protected one). The chat shows an activity row for each change.
- Through the `api` tool an agent may make the person's first vault (`POST /api/passwords/vault`, only while there is
  none; the setup agent does it at the level the person picked on its card, and turns the Passwords feature on
  first), add items, import a file (only adds: an
  item already there stays as it is) and generate a password. Renaming or deleting a vault and a lower level stay the
  person's. It can never read a secret:
  revealing an item is the person's own click in the app only (refused for agents and for requests from the server
  itself in multiplayer).

## Import

`server/pwimport.ts` reads the export files of 1Password (.1pux, CSV), Bitwarden (JSON, CSV; an encrypted JSON is
refused), Chrome/Edge/Brave, Firefox, Apple Passwords/Safari, LastPass, Dashlane, KeePass (XML) and KeePassXC (CSV),
Proton Pass (JSON, zip, CSV), NordPass, Keeper, Enpass, RoboForm, and any CSV with recognisable columns. The format is
detected from the file name and content. Settings › Passwords and keys shows what a file holds before it imports, and says
where each app exports its passwords. Importing the same file again updates items instead of adding copies (the
source's item id, else kind + title + websites + username, and the last 4 digits for cards; entries in one file that
share that key are numbered in file order, so each lands as its own item). It updates only the fields the source gives
and keeps the rest (such as a one-time-code secret, note, card, folder or website added in Dreamshift); the same holds for
a connected-vault sync and for moving an item into a vault that already holds the same import.

A CSV that Excel saved again on Windows (Windows-1252, or UTF-16 with a byte order mark) keeps its ü, é and €, in the
same way as the to-do import (`web/csvtext.ts`).

A login Google Password Manager saved in an Android app (the Chrome, Edge and Brave export:
`android://<certificate hash>@<package>/`) comes in as `androidapp://<package>`, as Bitwarden reads it, so the Android
app fills it in that app; the hash is not kept.

Every other field of an item that has no place of its own, hidden or plain, such as a bank's telephone PIN, a security
answer, a card PIN or a custom text field, goes into the item's notes as a `name: value` line after the item's own
notes (once, never a copy of the username or password). This holds for every format that has such fields: Bitwarden,
KeePass (XML), Proton Pass (JSON, zip), NordPass, Enpass, 1Password (1PUX), Keeper and a CSV of another app. A website
Dreamshift does not open (`ftp://`, `cmd://`) goes there too. What an import cannot bring along (a passkey, attached
files, 1Password documents, the other files of a Dashlane zip, notes over 10,000 characters, a row with nothing to
keep) is a warning in the preview.

The additional websites of a KeePass (XML) entry (`KP2A_URL`, `KP2A_URL_1`, …) become websites of the item, after its URL.

An export file on the person's paired computer imports without a file picker: `preview` and `import` take
`{ macPath, mac? }` instead of the file's data (`passwordPreviewFromComputer` / `passwordImportFromComputer` in
`web/api.ts`, so an agent's `api` tool has them). Dreamshift reads the file over the computer channel (`execOnMac`,
at most 30 MB, Mac guard rules apply; a Mac, Windows or Linux computer: on Windows PowerShell writes it in parts that
`file.read` takes, `server/winfile.ts`; never Dreamshift's own `.taskdesk` files) and parses it on
the server; its content never passes through the agent's chat. An agent may do it only where the person lets the
computer run commands without asking (as `run_on_mac` without a card). An export file holds the passwords in plain
text, so it should not stay on that disk: with `deleteAfter: true` the import moves the file to the computer's Trash
once it is complete (nothing failed, something added or updated, nothing left out: no warning, so also not a
passkey, an identity or the items over the limit; macOS `~/.Trash`, Linux `gio trash`, Windows the
Recycle Bin) and answers
`trashed`, `trashNote` and `warnings`; the setup agent always sets it and says so in one line, and asks the person to
delete the file when it stayed only because something failed; when something was left out, it passes on the warnings
and the file stays until the person has those items elsewhere. The setup agent also asks for an export of only the logins agents need, not the whole manager.

## Copying in a connected vault

A connected vault that fills at once (its token is on the server) can be copied into a Dreamshift vault (Settings ›
Passwords › Copy a connected vault in). With "Keep in sync" it is copied again every 6 hours (a 30-minute timer,
`TASKDESK_PASSWORD_SYNC=off` turns it off). A sync takes over a secret field only when it changed in the connected
vault since the last copy, so a password changed in Dreamshift stays until the connected vault changes it too (title,
websites and folder always follow the connected vault). Connected vaults that ask each time have no token on the
server: export them from the app and import the file.

## On the phone

Settings › Passwords and keys in the phone app (`ios/Dreamshift/PasswordVaults.swift`). The phone listener gives it
`GET /api/vault/passwords` (every vault with its public key, its `keep` box and the items with their sealed fields;
`phoneVaultsOf` in `pwstore.ts`) and `POST /api/vault/passwords/item|delete|restore|level`, only there, never in the app's
API. One Face ID opens the phone's keep copy of every vault's key with its Secure Enclave key; the fields open on the
phone. A change is sealed on the phone to the vault's public key (`putSealedItem`: the server checks each box names
that key and keeps the old ones in the history), so no secret passes the server in the clear, also for "never" vaults.
A new item's id comes from the phone (it is part of every field's AAD). Up a level works from anywhere; down needs the
vault's key, so the phone hands the token it opened over for that one change. A new phone key reseals the free vaults'
keep copies (`resealForPhone`); the other vaults stay readable only on the phone that had them.
A vault that none of the person's devices opens any more takes nothing new (add, move, import, a changed value: refused
with the reason, `vaultOpens`), so a move never deletes the only readable copy.

A vault's page on the phone (iPhone and Android alike) has what the web's has: Rename and Delete vault (the web's own
`POST /api/passwords/rename|delete-vault`, which the phone listener allows for the person's own vaults), and the
vault's Archive (n): archived items with Restore (`/api/vault/passwords/restore`) and Delete for good
(`/api/vault/passwords/delete` with `archive: false`). Delete vault and Delete for good cannot be undone: each asks
once more, then for Face ID (Android: fingerprint, face or the screen lock) before it goes.

Items on the phone are the web's too: Add item makes a Login, a Card or a Note; a card's number, name, expiry, security
code and billing ZIP are one sealed `card` field (the JSON of `cleanCard`, sealed on the phone; `last4` and `exp` go
along in the clear for the list); a note is its notes; a passkey changes only its title, notes and folder (never its
key or site). Every item has a folder, shown in the list and found by the search. Move to… is done on the phone: the
item's vault is open, every field is sealed again to the target vault for a new item id, the new item goes in through
`/api/vault/passwords/item` and the old one to its vault's archive (as the web's move); into or out of a protected
vault it asks for Face ID (Android: fingerprint, face or the screen lock) first. Move to a protected vault… is the web's
guided split: `GET /api/passwords/<slug>/suggestions` (only the suggestions; the phone listener does not allow the
item list) and `POST /api/passwords/move-many`, offered on a free vault's page and right after an import into one.

AutoFill (`ios/DreamshiftAutoFill`): the app saves the vaults as last seen (sealed fields only) and its Secure Enclave
key's blob (usable only on that phone, only after Face ID) into a Keychain group it shares with the extension
(`TASKDESK_PW_GROUP`), and after each unlock tells iOS the logins (site, username, `vault/item`) for the QuickType bar. The same usernames
go into that group too (`PwShared.users`), so the extension's list shows each login's account before Face ID (several
accounts of one site look alike otherwise); a login of a vault the app has not opened yet shows without one.
The extension works without the network: Face ID, the keep box, the vault key, then that one username and password.
The person turns it on in iOS Settings › General › AutoFill & Passwords › Dreamshift. It answers every way iOS asks:
a suggestion above the keyboard (the request-based calls of iOS 17+), the list (also the passkey-capable list call,
which gets the passwords), verification codes (iOS 18+, below) and long-press a field › AutoFill › Passwords (iOS 18+,
`ProvidesTextToInsert`: pick a login, then its username, password or code to insert). Face ID starts only once the
sheet is on screen (`viewDidAppear`), and a failure never closes the sheet: the list stays with the reason on top, so
a cancelled Face ID can be tried again. The sheet's view is pinned with constraints (a frame copied before iOS sized
the sheet left it blank). Passkeys are not in the vaults yet. The crypto is tested on both
ends with `server/pwfield.cases.json` (`server/pwstore.test.ts`, `ios/DreamshiftTests/PasswordVaultTests.swift`).

Android (`android/app/src/main/java/dev/taskdesk/mobile/vault/Passwords.kt`, `ui/Passwords.kt`, `autofill/`) reads the
same `GET /api/vault/passwords` and changes the level with the same `POST /api/vault/passwords/level`:

- A vault opens with one approval (fingerprint, face or screen lock): the website-logins key in the Keystore opens the
  `keep` box (purpose `keep`, never `release`), the token gives the vault's private key, and the phone opens each
  field itself with the AAD above. The key stays in memory only: on the Passwords page while it is open (5 minutes at
  most, closed when the app leaves the screen), for one fill elsewhere. Never on disk. Needs Android 12+ (key
  agreement in the Keystore).
- The list and the sealed items are cached on the phone (no-backup folder), so autofill answers at once and works
  while the server is out of reach; a fill fetches the vaults again first when the server answers (a changed password
  never fills the old one). Unpairing deletes the copy.
- Filling other apps: an `AutofillService` and, from Android 14, a Credential Manager `CredentialProviderService`.
  Suggestions come from the cache without opening anything and are locked; picking one opens the fill screen, which
  asks for the approval and only then opens the vault. A page's address counts only from a known browser signed
  with its own key (the privileged browsers list passkeys use; any other app could name any site in its views, or take
  a browser's package name); an app fits only a login that names it as `androidapp://<package>`.
  Everything else is the person's own pick from the list, which names the app. Same host rule as `login_fill`: the
  same host, a subdomain, then the same registrable domain. A lone email field (a contact form) offers nothing. All
  levels fill (they are the person's own devices; "never" is about agents). New logins can be saved from other
  apps (below).
- Copying a password or code is the person's own tap; the clipboard entry is marked sensitive and cleared after a
  minute. The Passwords pages and the fill screen are FLAG_SECURE.
- The crypto is tested with `server/pwstore.cases.json` (written by `scripts/pwstore-cases.ts`, opened by
  `PasswordsTest`).

## Saving from other apps

Both phone apps save a login typed into another app or a web page into a Dreamshift vault, and every vault level takes
it (agents can save into "never" vaults too; saving needs no key, only the vault's public key):

- Android: the autofill service asks to save what was typed into a password field (`SaveInfo`; the system's sheet,
  then `autofill/SaveActivity.kt`), and Credential Manager offers "Save to <vault>" when an app saves a password
  (`onBeginCreateCredentialRequest`, Android 14+).
- iPhone: the AutoFill extension takes iOS's save requests (`ASSavePasswordRequest`, iOS 26.2+, the
  `SupportsSavePasswordCredentials` capability; `SaveView` in `ios/DreamshiftAutoFill`). Older iOS versions never ask a
  third-party password manager to save, so there the login is added in the app.

The screen shows the login, its site or app and the vault (the one that already has a login for the site first).
Save asks for the person's approval (Face ID, fingerprint, face or screen lock), and only then does the phone seal the
username and password itself to the vault's public key (`PwSave.body` on both phones, the AAD of `fieldAad` with an
item id the phone made) and send them through `POST /api/vault/passwords/item` (`putSealedItem`). A vault the phone
can open is opened for that moment: a login already there for the same site or app and username gets the new
password (the old one goes to the item's history) instead of a copy, and the same password again saves nothing.

Where a login belongs: a page's address only from a known browser (Android) or the site iOS names, an app as
`androidapp://<package>`, which the server keeps in `urls` but never as a host (`appUrl` in `pwstore.ts`; agents and
`login_fill` match hosts only; importers keep these addresses too), so the next fill finds the app again.

While the server cannot be reached the sealed save waits on the phone (Android: the no-backup folder; iPhone: the
Keychain group shared with the extension) and goes with the next refresh; a save the server refuses is dropped. The
Dreamshift network is reached only through the app's node, so the app sends it when it opens (the extension does not send it itself). The new login fills at once on the iPhone (it joins the
vaults as last seen and iOS's QuickType list). Tests: `server/pwstore.test.ts`, Android `PasswordsTest`, iOS
`PasswordVaultTests`.

## Verification codes

A login's `otp` field (an otpauth://totp/… link or a bare base32 secret) gives its one-time codes, on every device
the same way (RFC 6238, SHA-1/256/512, 6 to 10 digits, a period of 10 to 300 s): the server for agents
(`parseTotp`/`totpCode` in `onepass.ts`), the iPhone (`PwTotp` in `PasswordShared.swift`) and Android (`Totp` in
`vault/Passwords.kt`), each tested with RFC 6238's own vectors.

- Filling: the iPhone's AutoFill extension is a verification-code provider (iOS 18+, `ProvidesOneTimeCodes`): after
  an unlock the app tells iOS a code entry per login with a code (`ASOneTimeCodeCredentialIdentity`, label = title and
  username), and the code field's suggestion or list opens the login with Face ID and fills the current code
  (`completeOneTimeCodeRequest`). Android's autofill fills one-time-code fields of the same login.
- Adding: Dreamshift is the phone's app for setting up codes. The iPhone app opens otpauth:// links (a site's QR code
  scanned with the camera, a tapped link, and iOS Settings › General › AutoFill & Passwords › Set Up Verification
  Codes Using › Dreamshift, which the provider capability puts it into): `AddCodeSheet` in `PasswordCodes.swift`.
  Android: `autofill/AddCodeActivity.kt` takes `otpauth://totp` links. Both show the site, the account and the code
  now, open the vaults with the approval, offer the login the code belongs to first (the issuer in the title or a
  host, the account as the username; `PwOtpLink.ranks` / `PwCode.ranks`) or a new login, and save the link as the
  `otp` field, sealed on the phone to the vault's key like every other field (`putSealedItem`). Only TOTP: an HOTP
  link or odd settings are refused with a word why.

## Passkeys

Dreamshift's vaults hold passkeys, and both phone apps are the phone's passkey provider: a site that asks for a new
passkey can save it in Dreamshift, and signs in with it again from Dreamshift (Safari and apps on the iPhone, browsers and
apps on Android 14+).

- Item: kind `passkey`, its website the relying party (`https://<rpId>`, the host is the rpId), its `username` field
  the account name, and one sealed field `passkey` with JSON `{v: 1, rpId, credentialId, userHandle, userName,
  userDisplayName?, key, alg: -7, createdAt}` (`Passkey` in `pwstore.ts`; ids and the 32-byte P-256 key base64url).
  Sealed on the phone to the vault's public key like every field, sent through `putSealedItem`
  (`POST /api/vault/passwords/item`), so the server never sees the key. The web's item route refuses passkeys; agents
  cannot list, fill, change or move them (`agentChange` refuses every item that is not a login, except the delete into
  the archive). They are not website logins of `login_fill`; the server browser's passkeys stay on the person's
  computer (`passkeyrelay.ts`).
- WebAuthn: ES256 only, attestation `none`, AAGUID `e7dd4194-41b1-43a8-bf5d-a22712a8583e` (Dreamshift), flags user
  present + verified + backup eligible + backed up, sign count always 0 (a synced passkey has no counter a site could
  check, like iCloud Keychain and Google Password Manager). The reference is `server/webauthn.ts` (CBOR, authenticator
  data, attestation object, signature, and the site's checks); `server/webauthn.test.ts` makes
  `server/passkey.cases.json` once, which the iPhone (`PasskeyTests`) and Android (`PasskeysTest`) match byte for byte
  and whose signature they verify.
- iPhone (`ProvidesPasskeys`, iOS 17+; `Passkeys.swift` shared by the app and the AutoFill extension): after an
  unlock the app tells iOS one `ASPasskeyCredentialIdentity` per passkey (rpId, user name, credential id, user handle);
  a sign-in from the suggestion or from Dreamshift's list asks Face ID, opens the vault's key, signs and answers
  `completeAssertionRequest`. A new passkey (`prepareInterface(forPasskeyRegistration:)`) shows the site, the account
  and the vault; Save asks Face ID, makes the key on the phone, seals it to the vault and answers
  `completeRegistrationRequest`; the sealed item waits on the phone (`PwShared.pending`) until it reaches the server,
  like a saved login, and fills at once from the phone's copy.
- Android (`autofill/PasskeyActivity.kt`, `vault/Passkeys.kt`; Credential Manager, Android 14+): `TaskdeskCredentials`
  offers "Save to <vault>" for a `CreatePublicKeyCredentialRequest` and one entry per fitting passkey for a
  `BeginGetPublicKeyCredentialOption`; each opens the approval (fingerprint, face or screen lock). The origin: a
  browser on Google's list of privileged browsers (`res/raw/privileged_browsers.json`, from
  gstatic.com/gpm-passkeys-privileged-apps/apps.json) names the page, and its client data hash is used as given; any
  other app gets `android:apk-key-hash:<…>` and must be allowed by the site's Digital Asset Links
  (`https://<rpId>/.well-known/assetlinks.json`, `get_login_creds` for that package and signing certificate), else
  Dreamshift refuses.
- The phones never write a passkey back on use (no counter), so a sign-in works offline from the phone's copy.

## Password-manager role on the devices (assessment, 07.12.2026)

Whether the phone and desktop apps can register with the system as a password manager, so other apps and browsers
can fill from Dreamshift:

| Platform | System API | Verdict |
| --- | --- | --- |
| iPhone | AutoFill Credential Provider extension (`ASCredentialProviderViewController`, Settings › Passwords and keys › AutoFill) | Built (see "On the phone" above). |
| Android | `AutofillService` (Android 8+) and Credential Manager's `CredentialProviderService` (Android 14+) | Built (see "On the phone"): both, from the phone's cached vaults, each fill behind the approval. Needs Android 12+ (key agreement in the Keystore). |
| Mac | the same AutoFill Credential Provider extension, inside a native app bundle | Not simple: the desktop app is Electron, so it would need a native app extension embedded, signed and provisioned with it. Left out for now. |
| Windows | no system API for third-party password autofill (Windows 11's plugin API covers passkeys only) | Not possible without a browser extension. Left out. |

The browser extension stays out for now.
