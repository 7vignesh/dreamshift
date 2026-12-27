# The iPhone and iPad app: for maintainers

How the public builds are made, and the security review. Building and pairing the app yourself: [../iphone.md](../iphone.md).

## Releases: TestFlight and the App Store

The maintainers' builds come from `.github/workflows/testflight.yml`: the nightly run (and a run by hand at once) uploads the
newest merged change to `ios/` as a build (version name: `package.json`'s version, the same on every platform; build number 2000 + the run
number; docs/RELEASING.md, "Version names") that only the internal TestFlight group "Team" gets at once (the
`edge` channel), and tags it `ios-b<build>` on its commit. A build reaches the public TestFlight link ("Public Beta",
the `beta` channel, after Apple's beta review) or the App Store (`stable`) only when it is promoted:
[Promote](../RELEASING.md#review-the-github-release-notes-before-publishing) picks the newest build whose tag is on or
before the promoted commit. By hand: `BUILD=<build> node
scripts/testflight-public.mjs` with the App Store Connect key. Until the first App Store release has been made by hand
in App Store Connect, a stable promotion says "not on the App Store yet" and leaves the iPhone out.

Every build checks the ids an installed app is known by before it uploads (`scripts/ios-archive-check.sh`: the bundle
ids of the app and its three extensions, the URL schemes `taskdesk` and `dreamshift`, the Keychain groups, the App Group,
the background refresh id): they never change, whatever the Xcode targets and folders are called (`ios/Dreamshift*`,
named `Taskdesk*` until v0.6.0). To try a change to the build itself before the merge, run the workflow as a dry run on
the branch: `gh workflow run testflight.yml --ref <branch> -f dry_run=true` builds the same Release archive unsigned and
checks it, without secrets, upload, tag or testers (its job is "Dry run (no upload)", which the nightly decision ignores).

## Security review (protected connectors and website logins)

From the threat model of docs/logins.md: a hacked server must not get the phone to hand over more than the person saw.
The same fixes as the Android app ([android.md](android.md), "Security review (phase 4)"):

- **Item-vault tokens:** the app remembers every vault it has seen as an item vault (tier `item`, its own list tokens,
  the item tokens of requests) and every vault it added itself (`ItemVaults` in `WebLogins.swift`, a file in the app's
  own storage). A website-login request whose `sealed` names one is refused before Face ID (`ApproveActions.login`);
  only on-request tokens are ever handed to Dreamshift.
- **OAuth endpoints:** Google's and Microsoft's authorize and token addresses are fixed in the app
  (`VaultOAuth.ENDPOINTS` in `VaultView.swift`). The server's provider entry still carries `authorizeUrl` and
  `tokenUrl` for older apps; this app ignores them, so the code and the refresh token never go anywhere else.
- **Read approvals:** a read approval asks for the app's own read scopes (`VaultOAuth.readScopes`, the same list as
  `SCOPES.read` in `server/vault.ts`), never falls back to an unscoped refresh, and sends no token whose granted scopes
  hold more than reading (`VaultOAuth.onlyReads`). Write approvals keep the server's write scopes and the fallback.

Tests: `ios/DreamshiftTests/VaultSecurityTests.swift`.
