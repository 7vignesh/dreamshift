// The task folder's Changes, its Files and the files opened from them: tabs of the right panel (RightPanel.tsx). A
// markdown file shows rendered or as source; Edit saves by itself while typing. The rules are in sidepane.ts.
import { escUsed } from "./typing.ts";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { api, type AllFiles, type Changes, type FileHit, type FileList, type FileText } from "./api.ts";
import { NO_FILES, closeFile, filterPaths, foldersTo, groupHits, openFile, readOpen, readQuery, takeFileLine, type FileLineTarget, type OpenFiles } from "./filetree.ts";
import { Input } from "./components/ui/input.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./components/ui/dropdown-menu.tsx";
import { I } from "./icons.tsx";
import { Md } from "./md.tsx";
import { useT } from "./i18n.ts";
import { baseName, crumbs, humanSize, isMarkdown, joinPath, splitDiff, statusWord, viewText, withLineEnds, type FileDiff } from "./sidepane.ts";
import { Button, CloseX, IconButton, Segmented, Shimmer } from "./ui.tsx";
import { ChangesSkeleton, FileCodeSkeleton } from "./skeletons.tsx";
import { Textarea } from "./components/ui/textarea.tsx";

// The Files tab keeps its folder per task while it is open (a breadcrumb in a file tab can set it).
const dirs = new Map<string, string>();
const dirListeners = new Set<() => void>();
export function setDir(taskId: string, path: string) {
  dirs.set(taskId, path);
  dirListeners.forEach((f) => f());
}

// Focus a specific file in the Changes tab (from an opened edit step's "Open diff" button).
const focusedChanges = new Map<string, { path: string; seq: number }>();
const changeFocusListeners = new Set<() => void>();
let changeFocusSeq = 0;
export function focusChangeFile(taskId: string, filePath: string) {
  focusedChanges.set(taskId, { path: filePath, seq: ++changeFocusSeq });
  changeFocusListeners.forEach((f) => f());
}
function matchChangePath(gitPath: string, target: string): boolean {
  if (!target) return false;
  const norm = target.replace(/\\/g, "/");
  return norm === gitPath || norm.endsWith("/" + gitPath);
}

function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [seq, setSeq] = useState(0);
  useEffect(() => {
    let live = true;
    setError("");
    load()
      .then((d) => live && setData(d))
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, seq]);
  return { data, error, reload: () => setSeq((s) => s + 1) };
}

function Crumbs({ folder, path, onDir }: { folder: string; path: string; onDir: (p: string) => void }) {
  const tr = useT();
  const list = crumbs(path);
  return (
    <nav className="sp-crumbs" aria-label={tr("Path")} title={path ? `${folder}/${path}` : folder}>
      <span className={`sp-crumb${list.length === 0 ? " is-last" : ""}`}>
        <Button variant="ghost" size="sm" onClick={() => onDir("")}>
          <span className="sp-crumb-label">{folder}</span>
        </Button>
      </span>
      {list.map((c, i) => (
        <span key={c.path} className={`sp-crumb${i === list.length - 1 ? " is-last" : ""}`}>
          <span className="sp-sep">/</span>
          <Button variant="ghost" size="sm" onClick={() => onDir(c.path)} title={c.path}>
            <span className="sp-crumb-label">{c.name}</span>
          </Button>
        </span>
      ))}
    </nav>
  );
}

export function ChangesView({ taskId, onOpen }: { taskId: string; onOpen: (path: string) => void }) {
  const tr = useT();
  const { data, error, reload } = useLoad<Changes>(() => api.changes(taskId), [taskId]);
  // While it shows: again every 10 s, so the agent's edits come in.
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === "visible" && reload(), 10_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId]);
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const [focus, setFocus] = useState(() => focusedChanges.get(taskId));
  const sectionRefs = useRef(new Map<string, HTMLElement>());
  useEffect(() => {
    const on = () => setFocus(focusedChanges.get(taskId));
    changeFocusListeners.add(on);
    on();
    return () => {
      changeFocusListeners.delete(on);
    };
  }, [taskId]);
  useEffect(() => {
    if (!focus || !data?.files.length) return;
    const hit = data.files.find((f) => matchChangePath(f.path, focus.path));
    if (!hit) return;
    setFolded((s) => {
      if (!s.has(hit.path)) return s;
      const n = new Set(s);
      n.delete(hit.path);
      return n;
    });
    requestAnimationFrame(() => sectionRefs.current.get(hit.path)?.scrollIntoView({ behavior: "smooth", block: "start" }));
  }, [focus, data]);
  if (error) return <p className="sp-note">{error}</p>;
  if (!data) return <ChangesSkeleton label={tr("Loading…")} />;
  if (!data.repo) return <p className="sp-note muted">{tr("This folder is not a git repository.")}</p>;
  if (!data.files.length) return <p className="sp-note muted">{tr("No changes. The working tree matches the last commit.")}</p>;
  const diffs = new Map<string, FileDiff>(splitDiff(data.diff).map((d) => [d.path, d]));
  const adds = [...diffs.values()].reduce((n, d) => n + d.adds, 0);
  const dels = [...diffs.values()].reduce((n, d) => n + d.dels, 0);
  return (
    <div className="sp-changes">
      <div className="sp-bar">
        <span>
          {data.files.length === 1 ? tr("{n} file changed", { n: 1 }) : tr("{n} files changed", { n: data.files.length })}
        </span>
        <span className="diff-add">+{adds}</span>
        <span className="diff-del">−{dels}</span>
        <span className="sp-fill" />
        <IconButton onClick={reload} tip={tr("Reload")} label={tr("Reload")}>
          <I.reload />
        </IconButton>
      </div>
      {data.files.map((f, idx) => {
        const d = diffs.get(f.path);
        const shut = folded.has(f.path);
        const isFocused = !!focus && matchChangePath(f.path, focus.path);
        const showAdds = !!d && (d.adds > 0 || d.dels === 0);
        const showDels = !!d && (d.dels > 0 || d.adds === 0);
        const hasBody = !!d || f.status === "??";
        return (
          <section
            key={f.path}
            ref={(el) => {
              if (el) sectionRefs.current.set(f.path, el);
              else sectionRefs.current.delete(f.path);
            }}
            style={{ "--sp-i": Math.min(idx, 7) } as CSSProperties}
            className={`sp-diff${shut ? " is-shut" : ""}${isFocused ? " sp-diff-focus" : ""}`}
          >
            <header>
              <IconButton
                size="sm"
                className="sp-fold"
                label={tr("Show the changes of {path}", { path: f.path })}
                tip={shut ? tr("Show the changes") : tr("Hide the changes")}
                aria-expanded={!shut}
                onClick={() => setFolded((s) => {
                  const n = new Set(s);
                  if (n.has(f.path)) n.delete(f.path);
                  else n.add(f.path);
                  return n;
                })}
              >
                <I.chevron />
              </IconButton>
              <Button variant="ghost" size="sm" className="sp-path" onClick={() => onOpen(f.path)} title={tr("Open the file")}>
                <span>{f.path}</span>
              </Button>
              <span className="sp-status">{tr(statusWord(f.status))}</span>
              {d && (
                <>
                  {showAdds && <span className="diff-add">+{d.adds}</span>}
                  {showDels && <span className="diff-del">−{d.dels}</span>}
                </>
              )}
            </header>
            {hasBody && (
              <div className="sp-diff-body" aria-hidden={shut || undefined} inert={shut || undefined}>
                <div className="sp-diff-inner">
                  {d && (
                    <pre className="sp-lines">
                      {d.lines.map((l, i) => (
                        <div key={i} className={`dl-${l.kind}`}>
                          <span className="dl-mark">{l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}</span>
                          {l.kind === "meta" ? tr(l.text) : l.text || " "}
                        </div>
                      ))}
                    </pre>
                  )}
                  {!d && f.status === "??" && <p className="sp-note muted sp-diff-note">{tr("New file, not added to git yet. Open it to see it.")}</p>}
                </div>
              </div>
            )}
          </section>
        );
      })}
      {data.cut && <p className="sp-note muted">{tr("The diff is long: the rest is cut off here.")}</p>}
    </div>
  );
}

// The Files tab: the open files on the left (a strip of their names, the one on screen below), the folder's tree on
// the right with a filter ("?" searches the files' text), Collapse all, a list/tree switch and a ⋯ menu. A file opened
// from Changes, the tree or a path in the chat joins the strip. The rules are in filetree.ts.
const OPEN_KEY = "filesOpen";
const opened = new Map<string, OpenFiles>();
const openListeners = new Set<() => void>();
function loadOpen() {
  if (opened.size) return;
  try {
    const all = JSON.parse(localStorage.getItem(OPEN_KEY) ?? "{}") as Record<string, unknown>;
    for (const [id, v] of Object.entries(all)) opened.set(id, readOpen(v));
  } catch {
    // Nothing kept, or broken: no open files.
  }
}
function keepOpen() {
  const entries = [...opened].filter(([, v]) => v.open.length).slice(-300);
  try {
    localStorage.setItem(OPEN_KEY, JSON.stringify(Object.fromEntries(entries.map(([id, v]) => [id, { open: v.open, active: v.active }]))));
  } catch {
    // Storage full or off: the files stay open for this session only.
  }
}
function setOpen(taskId: string, f: (s: OpenFiles) => OpenFiles) {
  loadOpen();
  const prev = opened.get(taskId) ?? NO_FILES;
  const next = f(prev);
  if (next === prev) return;
  opened.delete(taskId);
  opened.set(taskId, next);
  keepOpen();
  openListeners.forEach((l) => l());
}
/** Open a file of the task's folder in a Files tab (at a line, when given). The caller shows the tab. `key`: the tab's
 *  own store (paneltabs.ts `instKey`: the task's id for its first Files tab, `<task>~n` for the n-th). */
export const openInFiles = (key: string, path: string, line?: number) => setOpen(key, (s) => openFile(s, path, line));
/** A Files tab that closed (not the task's first one, whose open files stay for the next time): its open files go. */
export function dropFiles(key: string) {
  loadOpen();
  if (!opened.delete(key)) return;
  keepOpen();
  openListeners.forEach((l) => l());
}
/** The open files of a Files tab's store, kept up to date (the tab strip names a Files tab by its file). */
export function useOpenFiles(key: string): OpenFiles {
  loadOpen();
  const [, bump] = useState(0);
  useEffect(() => {
    const f = () => bump((n) => n + 1);
    openListeners.add(f);
    return () => void openListeners.delete(f);
  }, []);
  return opened.get(key) ?? NO_FILES;
}
/** All Files tabs' open files (read in render; `useOpenFiles` subscribes). */
export const openFilesOf = (key: string): OpenFiles => (loadOpen(), opened.get(key) ?? NO_FILES);


/** `store`: where this tab keeps its open files (several Files tabs of one task each have their own). */
export function FilesView({ taskId, folder, store = taskId }: { taskId: string; folder: string; store?: string }) {
  const tr = useT();
  const files = useOpenFiles(store);
  const takeLine = useCallback((target: FileLineTarget) => {
    setOpen(store, (s) => takeFileLine(s, target));
  }, [store]);
  const [raw, setRaw] = useState("");
  const query = readQuery(raw);
  const [view, setView] = useState<"tree" | "list">("tree");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(dirs.has(taskId) ? foldersTo(`${dirs.get(taskId)}/x`) : []));
  const [kids, setKids] = useState<Map<string, FileList | { error: string }>>(new Map());
  const [all, setAll] = useState<AllFiles | { error: string } | null>(null);
  const [hits, setHits] = useState<{ q: string; hits: FileHit[]; more: boolean } | { q: string; error: string } | null>(null);
  const [seq, setSeq] = useState(0);
  const filterRef = useRef<HTMLInputElement>(null);
  const fileTabsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!files.active) return;
    const el = fileTabsRef.current?.querySelector<HTMLElement>(".sp-tab.on");
    if (!el) return;
    const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ inline: "nearest", block: "nearest", behavior: reduced ? "auto" : "smooth" });
  }, [files.active, files.open.length]);

  const onFileTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const btns = Array.from(fileTabsRef.current?.querySelectorAll<HTMLButtonElement>(".sp-tab-name") ?? []);
    const at = btns.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const to = e.key === "ArrowRight" ? at + 1 : e.key === "ArrowLeft" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? btns.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    e.stopPropagation();
    const next = btns[(to + btns.length) % btns.length];
    next.focus();
    next.click();
  };

  // A breadcrumb in the open file (or an older "show this folder") opens the tree down to that folder.
  useEffect(() => {
    const f = () => {
      const d = dirs.get(taskId);
      if (d == null) return;
      setExpanded((s) => new Set([...s, ...foldersTo(`${d}/x`)]));
      setView("tree");
      setRaw("");
    };
    dirListeners.add(f);
    return () => void dirListeners.delete(f);
  }, [taskId]);

  const loadDir = useCallback((dir: string) => {
    api.files(taskId, dir).then(
      (l) => setKids((m) => new Map(m).set(dir, l.kind === "dir" ? l : { error: tr("Not a folder.") })),
      (e: unknown) => setKids((m) => new Map(m).set(dir, { error: e instanceof Error ? e.message : String(e) })),
    );
  }, [taskId, tr]);
  // The root and every open folder; again after Reload.
  useEffect(() => {
    for (const d of ["", ...expanded]) if (!kids.has(d)) loadDir(d);
  }, [expanded, kids, loadDir]);
  useEffect(() => {
    setKids(new Map());
    setAll(null);
    setHits(null);
  }, [taskId, seq]);
  // The whole file list, once, for the name filter and the list view.
  const wantAll = view === "list" || query.kind === "name";
  useEffect(() => {
    if (!wantAll || all) return;
    let live = true;
    api.allFiles(taskId).then((a) => live && setAll(a), (e: unknown) => live && setAll({ error: e instanceof Error ? e.message : String(e) }));
    return () => {
      live = false;
    };
  }, [wantAll, all, taskId]);
  // "?text": search the files' text, a moment after the last key.
  const text = query.kind === "text" ? query.text : "";
  useEffect(() => {
    if (!text || hits?.q === text) return;
    let live = true;
    const t = setTimeout(() => {
      api.grepFiles(taskId, text).then((r) => live && setHits({ q: text, ...r }), (e: unknown) => live && setHits({ q: text, error: e instanceof Error ? e.message : String(e) }));
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [text, hits, taskId]);

  const open = (path: string, line?: number) => openInFiles(store, path, line);
  const toggle = (dir: string) =>
    setExpanded((s) => {
      const n = new Set(s);
      if (n.has(dir)) n.delete(dir);
      else n.add(dir);
      return n;
    });
  const reveal = () => {
    if (!files.active) return;
    setExpanded((s) => new Set([...s, ...foldersTo(files.active!)]));
    setView("tree");
    setRaw("");
  };

  const fileRow = (path: string, label: string, depth: number, extra?: ReactNode) => (
    <li key={path}>
      <Button variant="ghost" size="sm" className={`fv-row${files.active === path ? " on" : ""}`} style={{ paddingLeft: 8 + depth * 14 }} onClick={() => open(path)} title={path}>
        <span className="fv-twist" />
        <I.code />
        <span className="sp-name">{label}</span>
        {extra}
      </Button>
    </li>
  );
  const tree = (dir: string, depth: number): ReactNode => {
    const l = kids.get(dir);
    if (!l) return <li className="fv-wait"><Shimmer>{tr("Loading…")}</Shimmer></li>;
    if ("error" in l) return <li className="fv-wait err">{l.error}</li>;
    if (!l.entries.length && depth === 0) return <li className="fv-wait">{tr("This folder is empty.")}</li>;
    return (
      <>
        {l.entries.filter((e) => e.name !== ".git").map((e) => {
          const p = joinPath(dir, e.name);
          if (!e.dir) return fileRow(p, e.name, depth);
          const on = expanded.has(p);
          return (
            <li key={p}>
              <Button variant="ghost" size="sm" className="fv-row" style={{ paddingLeft: 8 + depth * 14 }} onClick={() => toggle(p)} aria-expanded={on} title={p}>
                <span className="fv-twist">
                  <I.chevron />
                </span>
                <I.folder />
                <span className="sp-name">{e.name}</span>
              </Button>
              {on && <ul className="fv-tree fv-branch">{tree(p, depth + 1)}</ul>}
            </li>
          );
        })}
        {l.more && <li className="fv-wait">{tr("More files than shown here.")}</li>}
      </>
    );
  };

  let body: ReactNode;
  if (query.kind === "text") {
    if (!hits || hits.q !== text) body = <li className="fv-wait"><Shimmer>{tr("Searching…")}</Shimmer></li>;
    else if ("error" in hits) body = <li className="fv-wait err">{hits.error}</li>;
    else if (!hits.hits.length) body = <li className="fv-wait">{tr("No file holds this text.")}</li>;
    else
      body = (
        <>
          {groupHits(hits.hits).map((g) => (
            <li key={g.path}>
              <Button variant="ghost" size="sm" className="fv-row fv-hitfile" onClick={() => open(g.path, g.hits[0].line)} title={g.path}>
                <I.code />
                <span className="sp-name">{g.path}</span>
                <span className="sp-size">{g.hits.length}</span>
              </Button>
              <ul className="fv-tree">
                {g.hits.map((h) => (
                  <li key={h.line}>
                    <Button variant="ghost" size="sm" className="fv-row fv-hit" onClick={() => open(h.path, h.line)}>
                      <span className="fv-ln">{h.line}</span>
                      <span className="sp-name">{h.text.trim()}</span>
                    </Button>
                  </li>
                ))}
              </ul>
            </li>
          ))}
          {hits.more && <li className="fv-wait">{tr("More hits than shown here.")}</li>}
        </>
      );
  } else if (query.kind === "name" || view === "list") {
    if (!all) body = <li className="fv-wait"><Shimmer>{tr("Loading…")}</Shimmer></li>;
    else if ("error" in all) body = <li className="fv-wait err">{all.error}</li>;
    else {
      const paths = query.kind === "name" ? filterPaths(all.paths, query.words) : all.paths.slice(0, 2000);
      body = paths.length ? (
        <>
          {paths.map((p) => fileRow(p, view === "list" || query.kind === "name" ? p : baseName(p), 0))}
          {(all.more || (query.kind !== "name" && all.paths.length > 2000)) && <li className="fv-wait">{tr("More files than shown here.")}</li>}
        </>
      ) : (
        <li className="fv-wait">{tr("No file name matches.")}</li>
      );
    }
  } else body = tree("", 0);

  return (
    <div className="fv">
      <div className="fv-main">
        {files.open.length > 0 ? (
          <>
            <div className="fv-tabs" role="tablist" aria-label={tr("Open files")} ref={fileTabsRef} onKeyDown={onFileTabKey}>
              {files.open.map((p) => (
                <span key={p} className={`sp-tab${p === files.active ? " on" : ""}`}>
                  <Button variant="ghost" size="sm" className="sp-tab-name" role="tab" aria-selected={p === files.active} tabIndex={p === files.active ? 0 : -1} onClick={() => open(p)} title={p}>
                    <I.code />
                    <span>{baseName(p)}</span>
                  </Button>
                  <CloseX className="sp-tab-x" label={tr("Close {name}", { name: baseName(p) })} onClick={() => setOpen(store, (s) => closeFile(s, p))} />
                </span>
              ))}
            </div>
            {files.active && (
              <FileView
                key={files.active}
                taskId={taskId}
                folder={folder}
                path={files.active}
                line={files.line}
                onTakeLine={takeLine}
                onFolder={(dir) => {
                  setExpanded((s) => new Set([...s, ...foldersTo(`${dir}/x`)]));
                  setView("tree");
                  setRaw("");
                }}
              />
            )}
          </>
        ) : (
          <div className="fv-empty">
            <I.code />
            <p>{tr("Opened files show here. Pick a file in the file tree or click a file path in the chat.")}</p>
          </div>
        )}
      </div>
      <div className="fv-side" aria-label={tr("File tree")}>
        <div className="fv-bar">
          <Input
            ref={filterRef}
            className="fv-filter"
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && raw) {
                escUsed(e);
                setRaw("");
              }
            }}
            placeholder={tr("Filter or search with ?")}
            aria-label={tr("Filter or search with ?")}
          />
          <IconButton size="sm" onClick={() => setExpanded(new Set())} tip={tr("Collapse all")} label={tr("Collapse all")} disabled={view === "list" || query.kind !== "none"}>
            <I.shrink />
          </IconButton>
          <IconButton size="sm" onClick={() => setView((v) => (v === "tree" ? "list" : "tree"))} tip={view === "tree" ? tr("Show as a list") : tr("Show as a tree")} label={view === "tree" ? tr("Show as a list") : tr("Show as a tree")}>
            {view === "tree" ? <I.listView /> : <I.folder />}
          </IconButton>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton size="sm" tip={tr("More")} label={tr("More")}>
                <I.more />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setSeq((n) => n + 1)}>
                <I.reload /> {tr("Reload the files")}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!files.active} onSelect={reveal}>
                <I.search /> {tr("Show the open file in the tree")}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => filterRef.current?.focus()}>
                <I.filter /> {tr("Filter the files")}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => { setRaw("? "); setTimeout(() => filterRef.current?.focus(), 0); }}>
                <I.search /> {tr("Search in the files")}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!files.open.length} onSelect={() => setOpen(store, () => NO_FILES)}>
                <I.close /> {tr("Close all open files")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <ul className="fv-tree fv-root">{body}</ul>
      </div>
    </div>
  );
}

type Save = "idle" | "saving" | "saved" | "error";

export function FileView({ taskId, folder, path, line, onTakeLine, onFolder }: {
  taskId: string;
  folder: string;
  path: string;
  line?: FileLineTarget;
  onTakeLine: (target: FileLineTarget) => void;
  onFolder: (p: string) => void;
}) {
  const tr = useT();
  const { data, error, reload } = useLoad<FileList | FileText>(() => api.files(taskId, path), [taskId, path]);
  const file = data?.kind === "file" ? data : null;
  const md = isMarkdown(path);
  const [mode, setMode] = useState<"view" | "source" | "edit">(md && !line ? "view" : "source");
  // A path with a line (a search hit, "a.ts:120" in the chat): the source, scrolled to that line, which glows once.
  const srcRef = useRef<HTMLDivElement>(null);
  const [glow, setGlow] = useState<FileLineTarget | null>(null);
  useEffect(() => {
    if (!line) return;
    setMode("source");
    setGlow(line);
    onTakeLine(line);
  }, [line, onTakeLine]);
  const [text, setText] = useState<string | null>(null);
  const [save, setSave] = useState<Save>("idle");
  const [saveError, setSaveError] = useState("");
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<string | null>(null);
  // The file's time on disk when it was read or last saved: a save is refused when the agent changed it since.
  const base = useRef(0);
  useEffect(() => {
    if (file?.text != null && pending.current === null) {
      setText(file.text);
      base.current = file.mtime;
      setSave("idle");
    }
  }, [file]);

  const flush = useCallback(async () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const body = pending.current;
    if (body === null) return;
    setSave("saving");
    try {
      const r = await api.saveFile(taskId, path, body, base.current);
      base.current = r.mtime;
      if (pending.current === body) pending.current = null;
      setSave("saved");
      setSaveError("");
    } catch (e) {
      setSave("error");
      setSaveError(e instanceof Error ? e.message : String(e));
    }
  }, [taskId, path]);
  // Leaving the file (another tab, closing the pane) saves what is still waiting.
  useEffect(() => () => void flush(), [flush]);

  const edit = (v: string) => {
    setText(v);
    pending.current = withLineEnds(v, file?.text ?? "");
    setSave("idle");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), 700);
  };
  const copy = () => {
    if (text == null) return;
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="sp-file">
      <div className="sp-bar">
        <Crumbs folder={folder} path={path} onDir={(p) => (p === path ? undefined : onFolder(p))} />
        <span className="sp-fill" />
        {save !== "idle" && <span className={`sp-save ${save}${save === "saving" ? " td-shimmer-text" : ""}`}>{save === "saving" ? tr("Saving…") : save === "saved" ? tr("Saved") : tr("Not saved")}</span>}
        {file?.text != null && (
          <Segmented
            className="sp-modes"
            label={tr("View")}
            value={mode}
            onChange={setMode}
            options={[
              ...(md ? [{ value: "view" as const, label: tr("Rendered") }] : []),
              { value: "source" as const, label: tr("Source") },
              { value: "edit" as const, label: <><I.pencil /> {tr("Edit")}</> },
            ]}
          />
        )}
        <IconButton onClick={copy} disabled={text == null} tip={copied ? tr("Copied") : tr("Copy the file")} label={tr("Copy the file")}>
          {copied ? <I.check /> : <I.copy />}
        </IconButton>
        <IconButton
          onClick={() => {
            // After a refused save: drop the unsaved text and read the file again.
            if (save === "error") pending.current = null;
            if (pending.current === null) reload();
          }}
          tip={save === "error" ? tr("Reload from disk (drops your unsaved edit)") : tr("Reload from disk")} label={tr("Reload from disk")}
        >
          <I.reload />
        </IconButton>
      </div>
      {save === "error" && <p className="sp-note">{saveError || tr("The file could not be saved.")}</p>}
      {error && <p className="sp-note">{error}</p>}
      {!error && !file && <FileCodeSkeleton label={tr("Loading…")} />}
      {file?.binary && <p className="sp-note muted">{tr("{name} is a binary file ({size}).", { name: baseName(path), size: humanSize(file.size) })}</p>}
      {file?.tooBig && !file.binary && <p className="sp-note muted">{tr("{name} is too big to show here ({size}).", { name: baseName(path), size: humanSize(file.size) })}</p>}
      {text != null && mode === "view" && <Md className="sp-md" text={viewText(text)} />}
      {text != null && mode === "source" && <Source text={text} glow={glow} box={srcRef} />}
      {text != null && mode === "edit" && (
        <Textarea bare className="sp-edit" value={text} onChange={(e) => edit(e.target.value)} onBlur={() => void flush()} spellCheck={md} aria-label={tr("Edit {name}", { name: baseName(path) })} />
      )}
    </div>
  );
}

/** A file's text with line numbers; `glow`: the line to scroll to and mark. Long files stay one block (no numbers). */
function Source({ text, glow, box }: { text: string; glow: FileLineTarget | null; box: RefObject<HTMLDivElement | null> }) {
  const lines = text.split("\n");
  useEffect(() => {
    if (!glow) return;
    const el = box.current?.querySelector<HTMLElement>(`[data-line="${glow.number}"]`);
    el?.scrollIntoView({ block: "center" });
  }, [glow, box, text]);
  if (lines.length > 20000) return <pre className="sp-source">{text}</pre>;
  return (
    <div className="sp-source fv-source" ref={box} role="document">
      {lines.map((l, i) => (
        <div key={i} data-line={i + 1} className={glow?.number === i + 1 ? "fv-line glow" : "fv-line"}>
          <span className="fv-num">{i + 1}</span>
          <span className="fv-text">{l || " "}</span>
        </div>
      ))}
    </div>
  );
}
