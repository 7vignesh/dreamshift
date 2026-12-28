// ⌘F in a task: a find bar over the chat, like a browser's. It searches the text the chat shows (also in folded
// parts: the current match opens its <details>), marks every match with the CSS Custom Highlight API (no DOM
// changes, so React's tree stays untouched) and scrolls to the current one. It starts at the newest match (the chat
// opens at its end); ↵ goes up to older matches, ⇧↵ down to newer ones, esc closes.
import { escUsed } from "./typing.ts";
import { useEffect, useRef, useState, type RefObject } from "react";
import { I } from "./icons.tsx";
import { useT } from "./i18n.ts";
import { useOwns } from "./chatowner.ts";
import { IconButton, Shimmer } from "./ui.tsx";
import { Input } from "./components/ui/input.tsx";
import { OPEN_FIND, findCount, keepMatch, pieceRanges, stepMatch } from "./find.ts";

const ALL = "taskdesk-find";
const NOW = "taskdesk-find-now";

type HL = { set(name: string, h: unknown): void; delete(name: string): void };
const highlights = (): HL | null => (globalThis.CSS as unknown as { highlights?: HL } | undefined)?.highlights ?? null;
const Highlight = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;

const SKIP = "script,style,textarea,input,.chat-find";
/** How long new events wait before the matches are found again: a busy agent sent one every few ms, and each search
 *  walked the whole drawn chat and made every match again (~150 ms per event with 3,400 matches). */
const REFIND_MS = 400;
/** Elements whose text runs on with the text around them: bold, a link, inline code, a shell block's colored words. */
const INLINE = new Set(["A", "B", "CODE", "DEL", "EM", "I", "KBD", "MARK", "S", "SMALL", "SPAN", "STRONG", "SUB", "SUP", "U"]);

/** Every match of `query` in the text under `root`, as DOM ranges in reading order. The text nodes of one block are
 *  searched as one text, as the browser's own find does: a match may cross formatting ("npm install" in a shell block,
 *  "run `pnpm test`"), never a block's end or a <br>. */
function rangesIn(root: HTMLElement, query: string): Range[] {
  const out: Range[] = [];
  // Elements too, so a part that is not searched is skipped whole (one test per element, not a `closest` per text); a
  // <br> ends the text before it.
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (n) =>
      n.nodeType !== Node.ELEMENT_NODE || n.nodeName === "BR"
        ? NodeFilter.FILTER_ACCEPT
        : (n as Element).matches(SKIP)
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_SKIP,
  });
  let run: Node[] = [];
  let block: Element | null = null;
  const search = () => {
    for (const { start, end } of pieceRanges(run.map((t) => t.nodeValue ?? ""), query)) {
      const r = document.createRange();
      r.setStart(run[start[0]]!, start[1]);
      r.setEnd(run[end[0]]!, end[1]);
      out.push(r);
    }
    run = [];
  };
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    let b = n.parentElement;
    while (b && INLINE.has(b.tagName)) b = b.parentElement;
    if (b !== block || n.nodeName === "BR") search();
    block = b;
    if (n.nodeType === Node.TEXT_NODE) run.push(n);
  }
  search();
  return out;
}

export function ChatFind(props: {
  /** The chat's scroll area: the text is searched there. */
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Changes when the chat's content changes (new events): the matches are found again. */
  version: unknown;
  /** True while older pages of the chat are still loading or being drawn into the DOM. */
  loading?: boolean;
  /** True when loading older pages failed and some older messages are still missing. */
  incomplete?: boolean;
  onRetry?: () => void;
  /** Called right after jumping to a match so the chat's scroll anchor updates synchronously. */
  onJump?: () => void;
  onClose: () => void;
}) {
  const tr = useT();
  const [query, setQuery] = useState("");
  const [state, setState] = useState<{
    ranges: Range[];
    current: number;
    query: string;
    whileLoading: boolean;
  }>({ ranges: [], current: -1, query: "", whileLoading: !!props.loading });
  const input = useRef<HTMLInputElement>(null);
  const onJumpRef = useRef(props.onJump);
  onJumpRef.current = props.onJump;

  const mine = useOwns();
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
    const again = () => {
      if (!mine()) return;
      input.current?.focus();
      input.current?.select();
    };
    window.addEventListener(OPEN_FIND, again);
    return () => {
      window.removeEventListener(OPEN_FIND, again);
      highlights()?.delete(ALL);
      highlights()?.delete(NOW);
    };
  }, []);

  // Find again when the text changes (at once), when loading finishes (at once, so "No results" never flashes), or
  // when the chat changes (after REFIND_MS, once for a burst of events). Keep the current match anchored even when
  // older matches are prepended in front. Only the person's own step or new text scrolls to the match: a new event
  // must not pull the chat back to it.
  const goTo = useRef(true);
  const lastQuery = useRef(query);
  const lastLoading = useRef(!!props.loading);
  useEffect(() => {
    const loading = !!props.loading;
    const find = () => {
      const root = props.scrollRef.current;
      const found = root && query.trim() ? rangesIn(root, query) : [];
      setState((prev) => {
        const current =
          prev.query === query
            ? keepMatch(prev.ranges, prev.current, found, (a, b) => a.startContainer === b.startContainer && a.startOffset === b.startOffset)
            : found.length === 0
              ? -1
              : found.length - 1;
        return { ranges: found, current, query, whileLoading: loading };
      });
    };
    const queryChanged = lastQuery.current !== query;
    const loadingFinished = lastLoading.current && !loading;
    lastQuery.current = query;
    lastLoading.current = loading;
    if (queryChanged) {
      goTo.current = true;
      return find();
    }
    if (loadingFinished) return find();
    const t = window.setTimeout(find, REFIND_MS);
    return () => clearTimeout(t);
  }, [query, props.version, props.loading, props.scrollRef]);

  const { ranges, current } = state;

  // Mark all matches, mark the current one stronger and bring it into view.
  useEffect(() => {
    const hl = highlights();
    if (hl && Highlight) {
      if (ranges.length) hl.set(ALL, new Highlight(...ranges));
      else hl.delete(ALL);
      const now = ranges[current];
      if (now) hl.set(NOW, new Highlight(now));
      else hl.delete(NOW);
    }
    const now = ranges[current];
    if (!now || !goTo.current) return;
    goTo.current = false;
    const el = now.startContainer.parentElement;
    const folded = el?.closest("details:not([open])");
    if (folded) (folded as HTMLDetailsElement).open = true;
    const box = props.scrollRef.current;
    const rect = now.getBoundingClientRect();
    if (box && rect.height) {
      const view = box.getBoundingClientRect();
      if (rect.top < view.top + 60 || rect.bottom > view.bottom - 40) {
        box.scrollTop += rect.top - view.top - view.height / 3;
        onJumpRef.current?.();
      }
    } else if (el) {
      el.scrollIntoView({ block: "center" });
      onJumpRef.current?.();
    }
  }, [ranges, current, props.scrollRef]);

  const step = (s: 1 | -1) => {
    goTo.current = true;
    setState((prev) => ({ ...prev, current: stepMatch(prev.current, prev.ranges.length, s) }));
  };
  const busy = !!props.loading || (query.trim() !== "" && (state.query !== query || state.whileLoading));
  const count = findCount(current, ranges.length, query, busy);
  // find.ts gives the English counter ("3 of 12", "3 of 12…", "Searching…", "Loading…", "No results"); shown in the person's language.
  const countOf = /^(\d+) of (\d+)(…)?$/.exec(count);
  const shownCount =
    count === "No results"
      ? tr("No results")
      : count === "Searching…"
        ? tr("Searching…")
        : count === "Loading…"
          ? tr("Loading…")
          : countOf
            ? `${tr("{n} of {count}", { n: countOf[1], count: countOf[2] })}${countOf[3] ?? ""}`
            : count;

  return (
    <div className="chat-find" role="search">
      <span className="chat-find-icon">
        <I.search />
      </span>
      <Input
        bare
        ref={input}
        value={query}
        placeholder={tr("Find in this chat")}
        aria-label={tr("Find in this chat")}
        spellCheck={false}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          // The app's single-key shortcuts never see what is typed here.
          e.stopPropagation();
          if (e.key === "Enter") {
            e.preventDefault();
            step(e.shiftKey ? 1 : -1);
          } else if (e.key === "Escape") {
            escUsed(e);
            props.onClose();
          } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "g") {
            e.preventDefault();
            step(e.shiftKey ? 1 : -1);
          }
        }}
      />
      <span className={`chat-find-count${count === "No results" ? " none" : ""}`} role={busy ? "status" : undefined} aria-busy={busy || undefined}>
        {busy ? <Shimmer>{shownCount}</Shimmer> : shownCount}
      </span>
      {props.incomplete && !busy && props.onRetry && (
        <IconButton onClick={props.onRetry} tip={tr("Earlier messages did not load")} label={tr("Try again")}>
          <I.refresh />
        </IconButton>
      )}
      <IconButton disabled={!ranges.length} onClick={() => step(-1)} tip={tr("Older · ↵")} label={tr("Older match")}>
        <span className="chat-find-up">
          <I.chevron />
        </span>
      </IconButton>
      <IconButton disabled={!ranges.length} onClick={() => step(1)} tip={tr("Newer · ⇧↵")} label={tr("Newer match")}>
        <span className="chat-find-down">
          <I.chevron />
        </span>
      </IconButton>
      <IconButton onClick={props.onClose} tip={tr("Close · esc")} label={tr("Close find")}>
        <I.close />
      </IconButton>
    </div>
  );
}
