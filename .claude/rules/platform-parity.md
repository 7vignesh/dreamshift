---
paths:
  - "web/**"
  - "ios/**"
  - "android/**"
  - "electron/**"
  - "server/**"
  - "native/**"
  - "kit/**"
  - "design/parity-exceptions.json"
  - "scripts/parity*.mjs"
---

# Full parity across Dreamshift

Every person can reach the same action and result on web, desktop (Mac, Windows and Linux), iPhone, iPad and Android. Check the same permissions, filters, state changes, errors, retry, dismissal, undo and navigation. Check compact and wide layouts. A native gesture can replace a shortcut if the action stays reachable. Test the actual screen and the server contract on each client.

1. Change the clients together. Update the main interface actions and phone ids, Settings tree and actions, setup cases and desktop bridge as applicable. Read the corresponding rules in this directory. Add shared behavior cases wherever possible. A control on an existing screen still counts. Include route tests for mobile access.
2. Run `node scripts/parity.mjs "$(git merge-base HEAD origin/master)"` and the platform tests. CI compares the declared gaps with the base commit and lists the unresolved bugs separately. A gap cannot grow or return as `later`. For changes to an existing control with no inventory change, give the screen or action id and what you verified in a `Parity-check: ...` commit trailer. The control scan is a heuristic. Manually check custom components and behavior even if CI finds nothing.
3. Only Janik may approve an exception, individually. Show the difference, alternatives, consequences and the condition for restoring parity. Keep unapproved proposals out of the register. After approval record its decision reference, exact platforms, reason, review condition and distinctive mechanism names in `design/parity-exceptions.json`. The app manifests reflect that decision. The maintainer account records the decision in a PR. Never infer approval from a technical limitation, an old gap or a successful build.
4. Every update puts exceptions back up for review. Inspect the CI summary and check whether any changed capability, permission, API or input method makes an exception obsolete. CI checks edits and removals against the previous watch list and checks scope and manifest changes. For an unchanged restriction, replace its `review` with the technical finding (one or two sentences, at most 400 characters: the latest finding only, git log keeps the earlier ones). For changed scope or reason, get a new decision. When the limitation disappears, restore parity in that PR and remove the exception. Retire a removed feature's exception too.
