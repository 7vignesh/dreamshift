---
paths:
  - "server/webpush.ts"
  - "server/routes/notify.ts"
  - "web/webpush.ts"
  - "web/public/sw.js"
---

`server/webpush.ts` (+ `routes/notify.ts`, `web/webpush.ts`, `web/public/sw.js`): Web Push for the web UI in a browser, a third kind of device next to APNs and FCM in `push.ts` (same triggers; no library: RFC 8291 encryption and RFC 8292 VAPID with node:crypto). Subscriptions in `<data>/webpush-subs.json`; the VAPID key from `TASKDESK_SECRET_VAPID_PRIVATE_KEY` or made once into `<data>/webpush-vapid.json`. Only the browsers' push services are allowed as endpoints (`endpointAllowed`), and only the person's own request subscribes (never an agent). No silent pushes (Safari drops subscriptions that get them): an opened task closes its notification in the page (`clearShown`). Task pushes (`notifyTask`) and the test push (`POST /api/webpush/test`) read in the app language of the person each browser and phone belongs to, a browser or phone with no person in the owner's (`inLang` in `push.ts`, German in `web/i18n/de/server.ts`).

`noteBody` cuts `title` and `body` to 120 and 400 characters; a push still over one record (`MAX_PLAIN`, RFC 8291: `encrypt` throws above it) loses the recommended `answer`, its `askId` and its button. Test in `server/webpush.test.ts`.

See also (notes that name the same files; read them before you change shared rules): `http-server-routes`, `web-misc`.
