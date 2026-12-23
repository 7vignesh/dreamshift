---
paths:
  - "web/ChatFind.tsx"
  - "web/find.ts"
---

⌘F in a task: `web/ChatFind.tsx` (the find bar over the chat; CSS Custom Highlight API, no DOM changes; starts at the newest match, ↵ older, ⇧↵ newer, opens folded `<details>`), pure parts in `web/find.ts` (tested); App sends `OPEN_FIND` on ⌘F/Ctrl+F while a task is open (⌘ alone on the Mac, never ⌃⌘F, the system's full screen: `onlyModKey` in `web/keys.ts`). Find searches the text nodes of one block (a paragraph, a list item, a code block) as one text, as the browser's own find does: `rangesIn` joins them and `pieceRanges` (`web/find.ts`) maps each match back to the nodes it starts and ends in. So "npm install" is found in a shell block whose words are colored spans (`colorShell` in `web/md.tsx`), and so is a phrase around inline code, bold or a link. Only the tags in `INLINE` run on with the text around them; any other element and a `<br>` end the text, so two paragraphs never join.

Find and the sidebar's task search (`byTab` in `web/App.tsx`) fold text with the one search rule (`fold` in `web/find.ts` is `web/search.ts` `fold`, docs/search.md): case and accents do not count, ß is ss, a Turkish İ or ı counts as i. Folding can change the length (ß → ss), so find works on `matchRanges` (start and end in the original text, through `foldMap`), never on start + query length.
