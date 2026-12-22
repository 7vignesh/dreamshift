---
paths:
  - "web/keyhints.ts"
  - "web/KeyHint.tsx"
---

Shortcut hints (like Superhuman): a mouse click on a main action that has a key (Archive, Later, the mic, New task, Reply, Ask, Stop, a card option, Undo, Next task, All keys) may show a small pill "Next time: E to archive" for 2.6 s in the toast's place (below a toast). Buttons opt in with `data-hint="<id>"` (`data-hint-key` when the key varies); rare by design: one hint per 5 min, the same one once a day and five times in all, none once that key was used 3 times. Rules `web/keyhints.ts` (tested), pill `web/KeyHint.tsx`; off with Settings › Sessions › "Shortcut hints" or ⌘K (this device). A shifted letter or arrow, or a key with ⌘/Ctrl/Alt, is another key and does not count as using the hint's key.
