---
paths:
  - "server/browserdownloads.ts"
  - "server/uploadpaths.ts"
  - "server/macfocus.ts"
  - "server/macpointer.ts"
  - "kit/lib/cuabackground.mjs"
  - "server/macfocus.test.ts"
  - "server/macpointer.test.ts"
---

A download of the server browser whose name is taken gets a number before its extension (`name (2).ext`, `name (2).tar.gz` for a packed tar, `packedTar` as in `electron/downloads.cjs`).

`server/browserdownloads.ts` (server mode): files a page of the server browser downloads (the person or an agent) are saved in one folder per profile; the live view lists them in the downloads chip to save on the person's device or send to the task's agent. Multiplayer: Send to agent names the file's path in a message; `shareUploads` in `server/runner.ts` copies it into the owner's `~/tmp/taskdesk-uploads` like an upload (the owner's Linux user cannot read the service's browser folder), only from the owner's or a writer's own profile folder (`downloadProfile` in `server/uploadpaths.ts`, tested). `server/macfocus.ts`: the Mac's Dreamshift Chrome (`browser_mac`) may be driven over CDP, but `Page.bringToFront` and `Target.activateTarget` are answered without reaching Chrome and new tabs open in the background, so an agent never takes the person's focus. `server/macpointer.ts`: the same for Cua Driver (`cua_mac`): calls that would take the person's real pointer, focus or windows are refused before they reach the Mac (the rule is `kit/lib/cuabackground.mjs`, shared with the kit hook `cua-background`). Tests `macfocus.test.ts`, `macpointer.test.ts`.

The chip lists at most 20 downloads. Every active download keeps its frame awake until completion or cancellation, even after leaving the list. Its final event puts it back in view (`server/browserdownloads.test.ts`).

Copies sent to an agent use `uploadCopyName` with a stable fingerprint of the full source path, before
the shell-safe day/profile and filename suffix. Different files stay distinct even when cleanup or
truncation makes their readable names equal. Repeated copies of one source reuse its name; names stay
within 200 ASCII bytes. The same helper serves shared-server and paired-computer copies.
Tests: `server/uploadpaths.test.ts`.

See also (notes that name the same files; read them before you change shared rules): `cua-background`.

A completion event without a saved file uses the canceled state and releases the frame. Save and Send to agent remain available for completed files.
