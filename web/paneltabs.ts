// The right panel's tabs (RightPanel.tsx), like Claude's desktop app: each open tool is a tab; several stay open at
// once and keep their state while another one shows. Kept per task (`panelTabs` in local storage). Pure, tested in
// paneltabs.test.ts.

/** The tools of the panel. `file:<path>`: a file tab of older versions (files now open inside Files); read as Files.
 *  A tool can be open in several tabs, each with its own state: the first is the tool's own id (`local-browser`), the next
 *  ones `local-browser~2`, `local-browser~3`, … ("+" always opens a new one). */
export type Tool = "local-browser" | "browser" | "changes" | "files" | "terminal" | "jobs" | "details" | "chat";
export type TabId = Tool | `${Tool}~${number}` | `file:${string}`;
/** One task's panel. `open` with no tab: the panel shows the launcher in its middle (the "+" key on a closed panel);
 *  not `open` with tabs: the person hid the panel (its × at the right), and its tabs come back with the next open. */
export type PanelTabs = { tabs: TabId[]; active: TabId | null; open: boolean };

export const TOOLS: Tool[] = ["local-browser", "browser", "changes", "files", "terminal", "jobs", "details", "chat"];
/** Tools with one tab only: the server browser (one browser) and the side chats (one tab, its own strip of side chats
 *  inside). Never `browser~2` or `chat~2`. */
export const SINGLE: Tool[] = ["browser", "chat"];
export const CLOSED: PanelTabs = { tabs: [], active: null, open: false };

export const fileTab = (path: string): TabId => `file:${path}`;
export const filePath = (id: TabId): string | null => (id.startsWith("file:") ? id.slice(5) : null);
const INSTANCE = /^([a-z-]+)~([1-9]\d{0,2})$/;
const isTab = (v: unknown): v is TabId => {
  if (typeof v !== "string") return false;
  if ((TOOLS as string[]).includes(v) || (v.startsWith("file:") && v.length > 5)) return true;
  const m = INSTANCE.exec(v);
  return !!m && (TOOLS as string[]).includes(m[1]) && !(SINGLE as string[]).includes(m[1]) && Number(m[2]) >= 2;
};

/** The tool a tab shows (an old file tab: Files). */
export function toolOf(id: TabId): Tool {
  if (id.startsWith("file:")) return "files";
  const at = id.indexOf("~");
  return (at < 0 ? id : id.slice(0, at)) as Tool;
}
/** Which of the tool's tabs it is: 1 for the tool's own id, n for `tool~n`. */
export function instOf(id: TabId): number {
  const at = id.indexOf("~");
  return at < 0 || id.startsWith("file:") ? 1 : Number(id.slice(at + 1)) || 1;
}
/** The tab id of the tool's n-th tab. */
export const instId = (tool: Tool, n: number): TabId => (n <= 1 ? tool : `${tool}~${n}`);
/**
 * Where a tab keeps its own state (a preview's page, Files' open files, a shell): the task's id for the tool's first
 * tab (so what was kept before several tabs stays valid), `<task>~n` for the n-th.
 */
export const instKey = (taskId: string, id: TabId): string => (instOf(id) <= 1 ? taskId : `${taskId}~${instOf(id)}`);
/** The task and the tab number of such a key. */
export function splitKey(key: string): { taskId: string; n: number } {
  const at = key.indexOf("~");
  return at < 0 ? { taskId: key, n: 1 } : { taskId: key.slice(0, at), n: Number(key.slice(at + 1)) || 1 };
}

/** The id a new tab of the tool gets: the lowest free number (a closed tab's number comes free again). */
export function nextInstance(s: PanelTabs, tool: Tool): TabId {
  if (SINGLE.includes(tool)) return tool;
  for (let n = 1; ; n++) if (!s.tabs.includes(instId(tool, n))) return instId(tool, n);
}
/** "+": a new tab of the tool, at the end of the strip, on screen; one already open stays as it is (a tool with one tab
 *  only gets the focus on it). */
export const newTab = (s: PanelTabs, tool: Tool): PanelTabs => openTab(s, nextInstance(s, tool));

/**
 * The tab of the tool a key or the agent acts on: the one on screen when it is one of the tool's, else the one of
 * the tool shown last (`last`) while it is still open, else the tool's first open tab, else the tool's own id.
 */
export function instanceFor(s: PanelTabs, tool: Tool, last?: TabId | null): TabId {
  if (s.active && toolOf(s.active) === tool && s.tabs.includes(s.active)) return s.active;
  if (last && toolOf(last) === tool && s.tabs.includes(last)) return last;
  return s.tabs.find((t) => !t.startsWith("file:") && toolOf(t) === tool) ?? tool;
}

/** Tools that need little room (a list, not a page): the panel takes the details panel's width for them. */
export const isNarrow = (id: TabId | null) => !!id && (toolOf(id) === "details" || toolOf(id) === "jobs");

/** Open a tab, or focus it when it is open already. A new tab goes to the end of the strip. */
export function openTab(s: PanelTabs, id: TabId): PanelTabs {
  const tabs = s.tabs.includes(id) ? s.tabs : [...s.tabs, id];
  return { tabs, active: id, open: true };
}

/** Close a tab. When it was the active one, its right neighbour shows, else its left one. The last tab closes the
 *  panel; a hidden panel stays hidden. */
export function closeTab(s: PanelTabs, id: TabId): PanelTabs {
  const at = s.tabs.indexOf(id);
  if (at < 0) return s;
  const tabs = s.tabs.filter((t) => t !== id);
  if (!tabs.length) return { tabs, active: null, open: false };
  const active = s.active === id ? tabs[Math.min(at, tabs.length - 1)] : s.active;
  return { tabs, active, open: s.open };
}

/** Reorder current tabs and explicitly available extras. Tabs omitted from `order` stay at the end. */
export function reorderTabs(s: PanelTabs, order: TabId[], extras: TabId[] = []): PanelTabs {
  const available = new Set([...s.tabs, ...extras]);
  const seen = new Set<TabId>();
  const next: TabId[] = [];
  for (const id of order) {
    if (seen.has(id) || !available.has(id)) continue;
    seen.add(id);
    next.push(id);
  }
  for (const id of s.tabs) {
    if (!seen.has(id)) next.push(id);
  }
  if (next.length === s.tabs.length && next.every((id, i) => id === s.tabs[i])) return s;
  return { ...s, tabs: next };
}

/** `ids` with the item at `from` moved to index `to` (clamped). */
export function moveTab(ids: TabId[], from: number, to: number): TabId[] {
  if (from < 0 || from >= ids.length) return ids;
  const t = Math.max(0, Math.min(ids.length - 1, to));
  if (t === from) return ids;
  const next = [...ids];
  const [x] = next.splice(from, 1);
  next.splice(t, 0, x);
  return next;
}

/**
 * Where a horizontally dragged tab lands in a variable-width strip (`slots`: the tabs' boxes at drag start).
 * Compares the dragged tab's moved centre against its centre at each candidate index so narrow and wide neighbours
 * both switch cleanly at their midpoint without jitter.
 */
export function tabDropIndex(slots: { x: number; w: number }[], from: number, dx: number): number {
  if (slots.length < 2 || from < 0 || from >= slots.length) return Math.max(0, from);
  const gap = Math.max(0, slots[1].x - (slots[0].x + slots[0].w));
  const dragW = slots[from].w;
  const dragCenter = slots[from].x + dragW / 2 + dx;
  const others = slots.filter((_, i) => i !== from);
  let cursor = slots[0].x;
  let best = from;
  let bestDist = Infinity;
  for (let k = 0; k < slots.length; k++) {
    const dist = Math.abs(dragCenter - (cursor + dragW / 2));
    if (dist < bestDist) {
      bestDist = dist;
      best = k;
    }
    if (k < others.length) cursor += others[k].w + gap;
  }
  return best;
}

/** A key (V, D, F, T, ⌘\\): closes its tab when that one shows, else opens or focuses it. `shown`: the tab on screen.
 *  A key names the tool: while one of the tool's other tabs shows, it acts on that one. */
export function toggleTab(s: PanelTabs, id: TabId, shown: TabId | null): PanelTabs {
  const target = shown && !id.startsWith("file:") && !shown.startsWith("file:") && toolOf(shown) === toolOf(id) ? shown : id;
  return shown === target ? closeTab(s, target) : openTab(s, target);
}

/** The panel open with its launcher in the middle (no tab yet), or its tabs as they were. */
export const showPanel = (s: PanelTabs): PanelTabs => ({ ...s, open: true });
/** Hide the panel; its tabs stay for the next open. */
export const hidePanel = (s: PanelTabs): PanelTabs => ({ ...s, open: false });

/** Only the tabs whose tool is there now (`avail`): a panel whose last real tab closes, closes, and "+" on it shows
 *  the launcher, not tabs that cannot show (Details in a narrow window, a closed browser). */
export function keepOnly(s: PanelTabs, avail: (id: TabId) => boolean): PanelTabs {
  const tabs = s.tabs.filter(avail);
  if (tabs.length === s.tabs.length) return s;
  const active = s.active && tabs.includes(s.active) ? s.active : tabs[tabs.length - 1] ?? null;
  return { tabs, active, open: s.open && tabs.length > 0 };
}

/**
 * The tabs that show: the task's own, in their order, only those whose tool is there now (`avail`: a closed preview,
 * an ended terminal or a closed browser has no tab); then `extra` ones the task does not have yet (the docked browser
 * shows on every task).
 */
export function visibleTabs(s: PanelTabs, avail: (id: TabId) => boolean, extra: TabId[] = []): TabId[] {
  const own = s.tabs.filter(avail);
  return [...own, ...extra.filter((id) => !own.includes(id) && avail(id))];
}

/** The tab on screen: the active one when it shows, else the last one that shows (the newest), else none. */
export function activeTab(s: PanelTabs, visible: TabId[]): TabId | null {
  if (s.active && visible.includes(s.active)) return s.active;
  return visible.length ? visible[visible.length - 1] : null;
}

/** What the panel shows: its tabs, the launcher alone (open with none), or nothing (no column; also while hidden). */
export function panelMode(s: PanelTabs, visible: TabId[]): "tabs" | "empty" | null {
  if (!s.open && s.tabs.length) return null;
  if (visible.length) return "tabs";
  return s.open && !s.tabs.length ? "empty" : null;
}

/** At most this many tasks keep their panel in local storage (the oldest go first). */
export const KEEP = 300;

/** The kept panels from local storage; anything broken is dropped, never thrown. */
export function readAll(raw: string | null): Map<string, PanelTabs> {
  const out = new Map<string, PanelTabs>();
  if (!raw) return out;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!data || typeof data !== "object") return out;
  const entries: unknown[] = Array.isArray(data) ? data : Object.entries(data as Record<string, unknown>);
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [id, v] = entry;
    if (typeof id !== "string" || !v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    // A file tab from before the Files tab held its open files: it becomes the Files tab.
    // Legacy "preview" / "preview~N" tabs from before the rename become "local-browser" / "local-browser~N".
    const migrate = (v: unknown): unknown => (typeof v === "string" && (v === "preview" || v.startsWith("preview~")) ? `local-browser${v.slice("preview".length)}` : v);
    const asFiles = (t: TabId): TabId => (filePath(t) !== null ? "files" : t);
    const tabs = Array.isArray(o.tabs) ? [...new Set(o.tabs.map(migrate).filter(isTab).map(asFiles))] : [];
    const rawAct = migrate(o.active);
    const act = isTab(rawAct) ? asFiles(rawAct) : null;
    const active = act && tabs.includes(act) ? act : tabs[tabs.length - 1] ?? null;
    out.set(id, { tabs, active, open: typeof o.open === "boolean" ? o.open : tabs.length > 0 });
  }
  return out;
}

/** For local storage: the newest `keep` tasks as an ordered list (so all-digit ids keep their place). */
export function writeAll(all: Map<string, PanelTabs>, keep = KEEP): string {
  const entries = [...all.entries()];
  return JSON.stringify(entries.slice(Math.max(0, entries.length - keep)));
}

/** One task's panel changed: it moves to the end, so `writeAll` keeps the newest. */
export function setOne(all: Map<string, PanelTabs>, id: string, s: PanelTabs): Map<string, PanelTabs> {
  const next = new Map(all);
  next.delete(id);
  next.set(id, s);
  return next;
}
