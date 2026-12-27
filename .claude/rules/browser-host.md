---
paths:
  - "server/browserhost.ts"
  - "deploy/taskdesk-browser.service"
  - "server/browserproxy.ts"
  - "server/localhosts.ts"
  - "server/browser.ts"
  - "server/routes/browser.ts"
  - "server/browserhost.test.ts"
---

`server/browserhost.ts` (server mode): the browser host, its own unit `taskdesk-browser.service` (`deploy/taskdesk-browser.service`). It runs the server browser's Chromes and Xvfb screens, so a restart of `taskdesk.service` (every deploy) keeps tabs, sign-ins in progress and page state; the service connects over `$TASKDESK_DATA/browser/host.sock` and adopts the running Chrome. It imports nothing from `server/` but `browserproxy.ts` and the small pure files that one imports (`localhosts.ts`, `relaystatus.ts`); a deploy restarts it only when `browserhost.ts`, `browserproxy.ts`, `localhosts.ts` or its unit changed (`install-server.sh`). Without it (Mac, test instance) `browser.ts` starts Chrome itself as before. Tests `server/browserhost.test.ts`.

The host runs `ensure` and `stop` of one profile in request order (`enqueue`), so an overlapping start adopts the first Chrome; a failed start leaves the next one free to retry.

A host that started again by itself (a crash, an update of its unit alone) has no local proxy: while the Chromes use one, each Chrome start sends the host its settings first (`startViaHost` in `server/browser.ts`).

See also (notes that name the same files; read them before you change shared rules): `http-server-routes`, `server-browser`.
