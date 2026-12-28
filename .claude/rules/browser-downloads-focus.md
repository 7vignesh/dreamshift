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

A download of the server browser whose name is taken is numbered as in the desktop app (`packedTar`, `electron/downloads.cjs`; `desktop-app`).

`server/browserdownloads.ts` (server mode): files a page of the server browser downloads (the person or an agent) are saved in one folder per profile; the live view lists them in the downloads chip to save on the person's device or send to the task's agent. Send to agent names the file's path in a message; a session that cannot read the service's browser folder (the owner's Linux user in multiplayer, an SSH place, the person's computer) gets a copy in its `~/tmp/taskdesk-uploads` like an upload (`uploadsIn` and `sendUploadsTo` in `server/places.ts`), in multiplayer only from the owner's or a writer's own profile folder (`downloadProfile` in `server/uploadpaths.ts`, tested). The folder is `downloadsRoot()` in `server/browserdownloads.ts`. `server/macfocus.ts`: the Mac's Dreamshift Chrome (`browser_mac`) may be driven over CDP, but `Page.bringToFront` and `Target.activateTarget` are answered without reaching Chrome and new tabs open in the background, so an agent never takes the person's focus. `server/macpointer.ts`: the same for Cua Driver (`cua_mac`): calls that would take the person's real pointer, focus or windows are refused before they reach the Mac (the rule is `kit/lib/cuabackground.mjs`, shared with the kit hook `cua-background`). Tests `macfocus.test.ts`, `macpointer.test.ts`.

The chip lists at most 20 downloads. Every active download keeps its frame awake until completion or cancellation, even after leaving the list. Its final event puts it back in view; a completion without a saved file counts as canceled and releases the frame. Save and Send to agent stay available for completed files (`server/browserdownloads.test.ts`).

Copies sent to an agent are named by `uploadCopyName` (one helper for shared-server and paired-computer copies) from a fingerprint of the full source path: two files never share a name, and one file always gets its own again. Tests: `server/uploadpaths.test.ts`.

See also (notes that name the same files; read them before you change shared rules): `cua-background`.
