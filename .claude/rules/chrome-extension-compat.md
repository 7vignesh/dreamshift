---
paths:
  - "server/chromestore.ts"
  - "server/chromestore.test.ts"
  - "server/chromebridge.ts"
  - "server/routes/browser.ts"
  - "chrome-extension/extension/**"
  - "electron/chromerelay.cjs"
  - ".github/workflows/chrome-store.yml"
  - "scripts/chrome-store.mjs"
---

# Chrome extension: only what the live store version understands

- People run the extension from the Chrome Web Store; its review takes days and the server ships without waiting. So the
  server hands the store extension only what the version live in the store understands (docs/RELEASING.md, "The Chrome
  extension").
- A server change that needs a newer extension (new address, message, code, protocol): add the feature with its version
  to `EXT_NEEDS` in `server/chromestore.ts` (the Dreamshift version that brings it, e.g. `0.6.0`; the extension carries
  Dreamshift's version, the store number is `X.Y.Z.N` for a beta and `X.Y.Z.999` for a release), and check
  `extFeatureOn(feature, chromeBridgeStatus(person).extensionVersion)` before using it; refuse with
  `notInStoreText(feature)` (or fall back to the old way) when it is off. Never send it unconditionally.
- The live version: the store's public update check (`refreshStoreVersion`, every 6 h, 10 min after a failure, 4 s
  timeout, never older than `STORE_BASELINE`). Raise `STORE_BASELINE` to the newest `chrome-stable-v<version>` tag
  when you touch it. `TASKDESK_CHROME_STORE_VERSION` overrides and skips the check.
- Gated now: `relayV2` (0.5.0, every package of the new store items has it), the desktop app's loopback relay on the Dreamshift network: `POST /api/chromebridge/code`
  answers 409 with the text instead of a code 1.1.1 refuses. Developer install and the zip download are not gated (they
  carry the repo's extension). `GET /api/chromebridge` reports `storeVersion`.
- Store items: `CHROME_STORE_ID`, `CHROME_BETA_ID` (servers point to it once it has a version live, `betaLive`), and `LEGACY_STORE_ID` (the first item, gone from
  the store): a connected legacy extension is `legacyExtension` in the bridge status and the Your Chrome row asks to
  install the new one. The repo's manifest says `1000.0.0` (a developer install has every feature).
- Tests: `server/chromestore.test.ts` (also: the repo's manifest has every gated feature), `server/chromebridge.test.ts` (the extension's background.js runs there against one fake chrome API and WebSocket, `fakeExtension`: a new background fix gets one short test on it, no harness of its own), `scripts/chrome-store.test.mjs`.
