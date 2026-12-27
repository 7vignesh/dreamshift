---
paths:
  - "server/approval.ts"
  - "web/approval.ts"
  - "electron/approval.cjs"
  - "ios/Dreamshift/Dock.swift"
---

Approval cards (passkey OKs on another site's page, e.g. a production guard): `approval` on ask_user, `server/approval.ts` (checks, the `check` poller run from `startTimers` in `runner.ts`), web `web/approval.ts` (popup) + the box in `Dock.tsx`, Mac app `electron/approval.cjs` (a small Chrome app window), iPhone `ApprovalButton` in `ios/Dreamshift/Dock.swift` (Safari sheet). Spec: docs/cards.md, "Approval cards". "Not this machine" (`isLocalHost`) has one copy, in `electron/approval.cjs`; `server/approval.ts` loads it with `createRequire` (so the file is in `SHARED_SHELL` of `scripts/desktop-service.mjs`) and its host cases are tested in `electron/approval.test.cjs`.

See also (notes that name the same files; read them before you change shared rules): `cards-iphone`.
